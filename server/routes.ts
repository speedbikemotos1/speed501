
import type { Express } from "express";
import type { Server } from "http";
import { storage } from "./storage";
import { api } from "@shared/routes";
import { z } from "zod";
import { PAYMENT_MONTHS, type InsertOilSale, type InsertHelmetSale, type InsertSaddleSale, livraisonLines } from "@shared/schema";
import { setupAuth } from "./auth";
import { importCSVFromBuffer } from "./csv-import";
import { generateAllBackups, listBackups, getBackupFilePath } from "./backup";
import { readFileSync } from "fs";
import { db } from "./db";
import { sql, eq } from "drizzle-orm";

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  setupAuth(app);

  // DB health check — no auth required
  app.get("/api/health", async (_req, res) => {
    try {
      await db.execute(sql`SELECT 1`);
      res.json({ status: "ok" });
    } catch (e: any) {
      res.status(500).json({ status: "error", message: e.message });
    }
  });

  // Middleware to protect routes
  const isAuthenticated = (req: any, res: any, next: any) => {
    if (req.isAuthenticated()) return next();
    res.status(401).json({ message: "Non autorisé" });
  };

  // Manager-only middleware: applies after isAuthenticated.
  const isManager = (req: any, res: any, next: any) => {
    if (!req.isAuthenticated()) return res.status(401).json({ message: "Non autorisé" });
    if (req.user?.role !== "manager") {
      return res.status(403).json({ message: "Action réservée au gérant" });
    }
    next();
  };

  app.get(api.sales.list.path, isAuthenticated, async (req, res) => {
    const sales = await storage.getSales();
    res.json(sales);
  });

  app.get("/api/sales/:id", isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    
    const sale = await storage.getSale(id);
    if (!sale) return res.status(404).json({ message: "Sale not found" });
    res.json(sale);
  });

  app.get("/api/notifications", isAuthenticated, async (req, res) => {
    const notifications = await storage.getNotifications((req.user as any).id);
    res.json(notifications);
  });

  app.post("/api/notifications/mark-read", isAuthenticated, async (req, res) => {
    await storage.markNotificationsAsRead((req.user as any).id);
    res.json({ success: true });
  });

  app.delete("/api/notifications", isAuthenticated, async (req, res) => {
    await storage.clearNotifications((req.user as any).id);
    res.status(204).send();
  });

  app.post(api.sales.create.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.sales.create.input.parse(req.body);
      const sale = await storage.createSale(input);
      
      // Log notification
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "VENTE MOTO",
        target: `Facture ${sale.invoiceNumber}`,
        details: `Client: ${sale.clientName}`
      });

      res.status(201).json(sale);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      throw err;
    }
  });

  app.put(api.sales.update.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });

    try {
      const oldSale = await storage.getSale(id);
      const input = api.sales.update.input.parse(req.body);
      const sale = await storage.updateSale(id, input);

      // Detect if a payment was marked as paid
      let paymentAction = "MODIFICATION";
      let paymentDetails = `Client: ${sale.clientName}`;
      if (oldSale && input.payments) {
        const oldPayments = (oldSale.payments as any) || {};
        const newPayments = (input.payments as any) || {};
        const newlyPaid = Object.entries(newPayments)
          .filter(([month, val]: [string, any]) => val?.isPaid && !oldPayments[month]?.isPaid)
          .map(([month]) => month);
        if (newlyPaid.length > 0) {
          paymentAction = "PAIEMENT";
          paymentDetails = `Client: ${sale.clientName} — ${newlyPaid.join(", ")}`;
        }
      }

      await storage.createNotification({
        userId: (req.user as any).id,
        action: paymentAction,
        target: `Facture ${sale.invoiceNumber}`,
        details: paymentDetails
      });

      res.json(sale);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      // Handle generic errors (like not found from storage)
      res.status(500).json({ message: "Failed to update sale" });
    }
  });

  // -----------------------------
  // PHASE 3 / 6 — price-source reconciliation actions
  // -----------------------------

  // Helper: invoice total (sum of livraison_lines.montant_ttc) for a serial number.
  // Mirrors the SELECT used by /api/statistiques so both views stay in sync.
  async function getInvoiceTotalForChassis(chassisNumber: string): Promise<number | null> {
    if (!chassisNumber) return null;
    const r = await db.execute(sql`
      SELECT COALESCE(SUM(montant_ttc), 0) AS total
      FROM livraison_lines
      WHERE serial_number = ${chassisNumber}
    `);
    const rows: any[] = (r as any).rows ?? (r as any);
    const total = Number(rows?.[0]?.total ?? 0);
    return total > 0 ? total : null;
  }

  // Phase 8 brief: re-sync the linked sale every time an invoice line changes.
  // ALWAYS overwrite (no threshold). When the chassis has no remaining invoice
  // line, the sale falls back to "pending_invoice" with sell_price = NULL.
  async function syncSaleForChassis(chassisNumber: string): Promise<void> {
    const total = await getInvoiceTotalForChassis(chassisNumber);
    await storage.syncSaleFromInvoiceByChassis(chassisNumber, total ?? null);
  }

  // GET /api/chassis/:serial/info — purchase price + designation, used by the sale form for Phase 5 warnings
  app.get("/api/chassis/:serial/info", isAuthenticated, async (req, res) => {
    try {
      const serial = String(req.params.serial || "").trim();
      if (!serial) return res.json({ purchasePrice: null, designation: null });
      const r = await db.execute(sql`
        SELECT ps.purchase_price, p.designation
        FROM product_serials ps
        LEFT JOIN products p ON p.id = ps.product_id
        WHERE ps.serial_number = ${serial}
        LIMIT 1
      `);
      const rows: any[] = (r as any).rows ?? (r as any);
      const row = rows?.[0];
      if (!row) return res.json({ purchasePrice: null, designation: null });
      res.json({
        purchasePrice: row.purchase_price != null ? Number(row.purchase_price) : null,
        designation: row.designation ?? null,
      });
    } catch (e: any) {
      res.status(500).json({ message: e.message });
    }
  });

  // POST /api/sales/:id/correct-from-invoice — overwrite sales.total_to_pay with the invoice total
  app.post("/api/sales/:id/correct-from-invoice", isAuthenticated, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
      const sale = await storage.getSale(id);
      if (!sale || !sale.chassisNumber) return res.status(404).json({ message: "Vente ou chassis introuvable." });
      const invoiceTotal = await getInvoiceTotalForChassis(sale.chassisNumber);
      if (invoiceTotal == null) return res.status(400).json({ message: "Aucune facture/BL trouvé pour ce chassis." });
      const updated = await storage.correctSaleFromInvoice(id, invoiceTotal);
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "CORRECTION PRIX",
        target: `Facture ${updated.invoiceNumber}`,
        details: `Prix vente aligné sur facture: ${Math.round(invoiceTotal)} TND (chassis ${sale.chassisNumber})`,
      });
      res.json({ ...updated, invoiceTotal: Math.round(invoiceTotal) });
    } catch (e: any) {
      res.status(500).json({ message: e.message ?? "Échec de la correction." });
    }
  });

  // POST /api/sales/:id/mark-reviewed — keep total but acknowledge the gap is intentional
  app.post("/api/sales/:id/mark-reviewed", isAuthenticated, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
      const updated = await storage.markSaleReviewed(id);
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "VÉRIFICATION PRIX",
        target: `Facture ${updated.invoiceNumber}`,
        details: `Écart prix marqué comme vérifié (chassis ${updated.chassisNumber ?? "—"})`,
      });
      res.json(updated);
    } catch (e: any) {
      res.status(500).json({ message: e.message ?? "Échec." });
    }
  });

  app.delete(api.sales.delete.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    
    const sale = await storage.getSale(id);
    if (sale) {
      await storage.deleteSale(id);
      
      // Log notification
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "SUPPRESSION",
        target: `Facture ${sale.invoiceNumber}`,
        details: `Client: ${sale.clientName} — Vente moto supprimée`
      });
    }

    res.status(204).send();
  });

  app.post(api.sales.bulkCreate.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.sales.bulkCreate.input.parse(req.body);
      const sales = await storage.bulkCreateSales(input);
      res.status(201).json(sales);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({
          message: err.errors[0].message,
          field: err.errors[0].path.join('.'),
        });
      }
      throw err;
    }
  });

  // CSV Import endpoint
  app.post("/api/sales/import-csv", isAuthenticated, async (req, res) => {
    try {
      if (!req.body || !req.body.csv) {
        return res.status(400).json({ message: "CSV data is required" });
      }

      // Handle base64 encoded CSV or direct text
      let csvBuffer: Buffer;
      if (typeof req.body.csv === "string") {
        // Try to decode as base64 first, if that fails, use as plain text
        try {
          csvBuffer = Buffer.from(req.body.csv, "base64");
        } catch {
          csvBuffer = Buffer.from(req.body.csv, "utf-8");
        }
      } else {
        return res.status(400).json({ message: "Invalid CSV format" });
      }

      const result = await importCSVFromBuffer(csvBuffer, {
        skipDuplicates: req.body.skipDuplicates !== false,
      });

      // Log notification
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "IMPORT CSV",
        target: "Import de données",
        details: `${result.added} nouveaux enregistrements ajoutés, ${result.skipped} doublons ignorés`,
      });

      res.status(200).json(result);
    } catch (err: any) {
      console.error("CSV import error:", err);
      res.status(400).json({
        message: err.message || "Failed to import CSV",
      });
    }
  });

  // -----------------------------
  // Oil module (stock + sales)
  // -----------------------------

  app.get(api.oil.stock.get.path, isAuthenticated, async (_req, res) => {
    const stock = await storage.getOilStock();
    res.json(stock);
  });

  app.get(api.oil.sales.list.path, isAuthenticated, async (_req, res) => {
    const rows = await storage.getOilSales();
    res.json(rows);
  });

  app.post(api.oil.sales.create.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.oil.sales.create.input.parse(req.body);
      const row = await storage.createOilSale(input);
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "VENTE HUILE",
        target: `Vente huile du ${row.date}`,
        details: `Client: ${row.client || "—"} — ${row.prix} TND`
      });
      res.status(201).json(row);
    } catch (err: any) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message, field: err.errors[0].path.join(".") });
      }
      if (err?.status === 400) return res.status(400).json({ message: err.message || "Stock insuffisant" });
      throw err;
    }
  });

  app.put(api.oil.sales.update.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    try {
      const input = api.oil.sales.update.input.parse(req.body);
      const row = await storage.updateOilSale(id, input);
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "MODIFICATION",
        target: `Vente huile du ${row.date}`,
        details: `Client: ${row.client || "—"} — modifiée`
      });
      res.json(row);
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      if (err?.status === 404) return res.status(404).json({ message: "Not found" });
      throw err;
    }
  });

  app.delete(api.oil.sales.delete.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    await storage.deleteOilSale(id);
    await storage.createNotification({
      userId: (req.user as any).id,
      action: "SUPPRESSION",
      target: `Vente huile #${id}`,
      details: `Vente huile supprimée`
    });
    res.status(204).send();
  });

  app.get(api.oil.purchases.list.path, isAuthenticated, async (_req, res) => {
    const rows = await storage.getOilPurchases();
    res.json(rows);
  });

  app.post(api.oil.purchases.create.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.oil.purchases.create.input.parse(req.body);
      const row = await storage.createOilPurchase(input);
      res.status(201).json(row);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message, field: err.errors[0].path.join(".") });
      }
      throw err;
    }
  });

  app.delete(api.oil.purchases.delete.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    await storage.deleteOilPurchase(id);
    res.status(204).send();
  });

  // -----------------------------
  // Helmets module (stock + sales)
  // -----------------------------

  app.get(api.helmets.stock.get.path, isAuthenticated, async (_req, res) => {
    const rows = await storage.getHelmetStock();
    res.json(rows);
  });

  app.get(api.helmets.sales.list.path, isAuthenticated, async (_req, res) => {
    const rows = await storage.getHelmetSales();
    res.json(rows);
  });

  app.post(api.helmets.sales.create.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.helmets.sales.create.input.parse(req.body);
      const row = await storage.createHelmetSale(input);
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "VENTE CASQUE",
        target: `Casque — ${row.designation}`,
        details: `Client: ${row.nomPrenom || "—"} — ${row.montant} TND`
      });
      res.status(201).json(row);
    } catch (err: any) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message, field: err.errors[0].path.join(".") });
      }
      if (err?.status === 400) return res.status(400).json({ message: err.message || "Stock insuffisant" });
      throw err;
    }
  });

  app.put(api.helmets.sales.update.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    try {
      const input = api.helmets.sales.update.input.parse(req.body);
      const row = await storage.updateHelmetSale(id, input);
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "MODIFICATION",
        target: `Casque — ${row.designation}`,
        details: `Client: ${row.nomPrenom || "—"} — modifié`
      });
      res.json(row);
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      if (err?.status === 404) return res.status(404).json({ message: "Not found" });
      throw err;
    }
  });

  app.delete(api.helmets.sales.delete.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    await storage.deleteHelmetSale(id);
    await storage.createNotification({
      userId: (req.user as any).id,
      action: "SUPPRESSION",
      target: `Vente casque #${id}`,
      details: `Vente casque supprimée`
    });
    res.status(204).send();
  });

  app.get(api.helmets.purchases.list.path, isAuthenticated, async (_req, res) => {
    const rows = await storage.getHelmetPurchases();
    res.json(rows);
  });

  app.post(api.helmets.purchases.create.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.helmets.purchases.create.input.parse(req.body);
      const row = await storage.createHelmetPurchase(input);
      res.status(201).json(row);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message, field: err.errors[0].path.join(".") });
      }
      throw err;
    }
  });

  app.delete(api.helmets.purchases.delete.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    await storage.deleteHelmetPurchase(id);
    res.status(204).send();
  });

  // -----------------------------
  // Saddles (Cache Selle)
  // -----------------------------

  app.get(api.saddles.stock.get.path, isAuthenticated, async (_req, res) => {
    const stock = await storage.getSaddleStock();
    res.json(stock);
  });

  app.get(api.saddles.sales.list.path, isAuthenticated, async (_req, res) => {
    const rows = await storage.getSaddleSales();
    res.json(rows);
  });

  app.post(api.saddles.sales.create.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.saddles.sales.create.input.parse(req.body);
      const row = await storage.createSaddleSale(input);
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "VENTE SELLE",
        target: `Vente selle du ${row.date}`,
        details: `Client: ${row.client || "—"} — ${row.prix} TND`
      });
      res.status(201).json(row);
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message, field: err.errors[0].path.join(".") });
      if (err?.status === 400) return res.status(400).json({ message: err.message || "Stock insuffisant" });
      throw err;
    }
  });

  app.put(api.saddles.sales.update.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    try {
      const input = api.saddles.sales.update.input.parse(req.body);
      const row = await storage.updateSaddleSale(id, input);
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "MODIFICATION",
        target: `Vente selle du ${row.date}`,
        details: `Client: ${row.client || "—"} — modifiée`
      });
      res.json(row);
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      if (err?.status === 404) return res.status(404).json({ message: "Not found" });
      throw err;
    }
  });

  app.delete(api.saddles.sales.delete.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    await storage.deleteSaddleSale(id);
    await storage.createNotification({
      userId: (req.user as any).id,
      action: "SUPPRESSION",
      target: `Vente selle #${id}`,
      details: `Vente selle supprimée`
    });
    res.status(204).send();
  });

  app.get(api.saddles.purchases.list.path, isAuthenticated, async (_req, res) => {
    const rows = await storage.getSaddlePurchases();
    res.json(rows);
  });

  app.post(api.saddles.purchases.create.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.saddles.purchases.create.input.parse(req.body);
      const row = await storage.createSaddlePurchase(input);
      res.status(201).json(row);
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message, field: err.errors[0].path.join(".") });
      throw err;
    }
  });

  app.delete(api.saddles.purchases.delete.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    await storage.deleteSaddlePurchase(id);
    res.status(204).send();
  });

  // -----------------------------
  // Deferred / Divers (stock + sales + purchases)
  // -----------------------------

  app.get(api.deferred.stock.get.path, isAuthenticated, async (_req, res) => {
    const rows = await storage.getDiversStock();
    res.json(rows);
  });

  app.get(api.deferred.sales.list.path, isAuthenticated, async (_req, res) => {
    const rows = await storage.getDeferredSales();
    res.json(rows);
  });

  app.post(api.deferred.sales.create.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.deferred.sales.create.input.parse(req.body);
      const row = await storage.createDeferredSale(input);
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "VENTE DIVERS",
        target: `${row.designation || "Article divers"}`,
        details: `Client: ${row.nomPrenom || "—"} — ${row.montant} TND`
      });
      res.status(201).json(row);
    } catch (err: any) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message, field: err.errors[0].path.join(".") });
      }
      if (err?.status === 400) return res.status(400).json({ message: err.message || "Stock insuffisant" });
      throw err;
    }
  });

  app.put(api.deferred.sales.update.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    try {
      const input = api.deferred.sales.update.input.parse(req.body);
      const row = await storage.updateDeferredSale(id, input);
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "MODIFICATION",
        target: `${row.designation || "Article divers"}`,
        details: `Client: ${row.nomPrenom || "—"} — modifié`
      });
      res.json(row);
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      if (err?.status === 404) return res.status(404).json({ message: "Not found" });
      throw err;
    }
  });

  app.delete(api.deferred.sales.delete.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    await storage.deleteDeferredSale(id);
    await storage.createNotification({
      userId: (req.user as any).id,
      action: "SUPPRESSION",
      target: `Vente divers #${id}`,
      details: `Vente divers supprimée`
    });
    res.status(204).send();
  });

  app.get(api.deferred.purchases.list.path, isAuthenticated, async (_req, res) => {
    const rows = await storage.getDiversPurchases();
    res.json(rows);
  });

  app.post(api.deferred.purchases.create.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.deferred.purchases.create.input.parse(req.body);
      const row = await storage.createDiversPurchase(input);
      res.status(201).json(row);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message, field: err.errors[0].path.join(".") });
      }
      throw err;
    }
  });

  app.delete(api.deferred.purchases.delete.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    await storage.deleteDiversPurchase(id);
    res.status(204).send();
  });

  // -----------------------------
  // Clients
  // -----------------------------

  app.get(api.clients.list.path, isAuthenticated, async (_req, res) => {
    const rows = await storage.getClients();
    res.json(rows);
  });

  app.post(api.clients.create.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.clients.create.input.parse(req.body);
      const row = await storage.createClient(input);
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "NOUVEAU CLIENT",
        target: row.nomPrenom,
        details: `Tél: ${row.numeroTelephone || "—"} — #${row.uniqueNumber || "—"}`
      });
      res.status(201).json(row);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return res.status(400).json({ message: err.errors[0].message, field: err.errors[0].path.join(".") });
      }
      throw err;
    }
  });

  app.put(api.clients.update.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    try {
      const input = api.clients.update.input.parse(req.body);
      const row = await storage.updateClient(id, input);
      await storage.createNotification({
        userId: (req.user as any).id,
        action: "MODIFICATION CLIENT",
        target: row.nomPrenom,
        details: `Client #${row.uniqueNumber || row.id} modifié`
      });
      res.json(row);
    } catch (err: any) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: err.errors[0].message });
      if (err?.status === 404) return res.status(404).json({ message: "Not found" });
      throw err;
    }
  });

  app.delete(api.clients.delete.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    await storage.deleteClient(id);
    await storage.createNotification({
      userId: (req.user as any).id,
      action: "SUPPRESSION CLIENT",
      target: `Client #${id}`,
      details: `Client supprimé`
    });
    res.status(204).send();
  });

  // -----------------------------
  // Bons de Livraison & Factures (legacy v1 endpoints — kept as no-op stubs
  // for frontend backward-compat; data lives entirely in livraisons / factures
  // (v2) tables now. The v1 delivery_note_lines table has been dropped.)
  // -----------------------------

  app.get("/api/bons-livraison", isAuthenticated, async (_req, res) => res.json([]));
  app.get("/api/bons-livraison/next-number", isAuthenticated, async (_req, res) => {
    try { res.json({ bonNumber: await storage.nextDeliveryNoteNumber() }); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  app.get("/api/factures", isAuthenticated, async (_req, res) => res.json([]));
  app.get("/api/factures/next-number", isAuthenticated, async (_req, res) => {
    try { res.json({ factureNumber: await storage.nextFactureNumber() }); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  // -----------------------------
  // Factures V2 (header + lines + draft/validated workflow)
  // -----------------------------

  app.get("/api/factures-v2", isAuthenticated, async (_req, res) => {
    try { res.json(await storage.getFacturesV2()); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  app.get("/api/factures-v2/:id", isAuthenticated, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const f = await storage.getFactureV2WithLines(id);
      if (!f) return res.status(404).json({ message: "Introuvable" });
      res.json(f);
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  app.post("/api/factures-v2", isAuthenticated, async (req, res) => {
    try {
      const { factureNumber, bonRef, date, commercial, clientId, clientName, idClient, matriculeFiscal, adresseClient, phoneClient } = req.body;
      if (!factureNumber) return res.status(400).json({ message: "Numéro de facture manquant" });
      const fac = await storage.createFactureV2({
        factureNumber, bonRef: bonRef ?? "", date, commercial: commercial ?? "",
        clientId: clientId ?? null, clientName: clientName ?? "", idClient: idClient ?? "",
        matriculeFiscal: matriculeFiscal ?? "", adresseClient: adresseClient ?? "", phoneClient: phoneClient ?? "",
        status: "draft",
      } as any);
      res.status(201).json(fac);
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  app.post("/api/factures-v2/:id/lines", isAuthenticated, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const fac = await storage.getFactureV2WithLines(id);
      if (!fac) return res.status(404).json({ message: "Facture introuvable" });
      if (fac.status === "validated") return res.status(400).json({ message: "Facture validée, modification impossible" });
      const line = await storage.addFactureV2Line(id, {
        factureNumber: fac.factureNumber, bonRef: fac.bonRef, date: fac.date, commercial: fac.commercial,
        client: fac.clientName, idClient: fac.idClient, matriculeFiscal: fac.matriculeFiscal,
        adresseClient: fac.adresseClient, phoneClient: fac.phoneClient,
        ref: req.body.ref ?? "", designation: req.body.designation ?? "",
        qte: req.body.qte ?? 1, prix: req.body.prix ?? 0, tva: req.body.tva ?? "19%",
        remise: req.body.remise ?? 0, prixTtc: req.body.prixTtc ?? 0,
        montantHt: req.body.montantHt ?? 0, montantTva: req.body.montantTva ?? 0, montantTtc: req.body.montantTtc ?? 0,
      } as any);
      res.status(201).json(line);
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  app.put("/api/factures-v2/:id", isAuthenticated, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const fac = await storage.getFactureV2WithLines(id);
      if (!fac) return res.status(404).json({ message: "Introuvable" });
      if (fac.status === "validated" && (req.user as any)?.role !== "manager") {
        return res.status(403).json({ message: "Facture validée — édition réservée au gérant" });
      }
      const { lines, header } = req.body;
      if (header) await storage.updateFactureV2(id, header);
      if (Array.isArray(lines)) await storage.replaceFactureV2Lines(id, lines);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  app.delete("/api/factures-v2/:id", isAuthenticated, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const fac = await storage.getFactureV2WithLines(id);
      if (!fac) return res.status(204).send();
      if (fac.status === "validated" && (req.user as any)?.role !== "manager") {
        return res.status(403).json({ message: "Facture validée — suppression réservée au gérant" });
      }
      await storage.deleteFactureV2(id);
      res.status(204).send();
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  app.post("/api/factures-v2/:id/validate", isAuthenticated, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const fac = await storage.validateFactureV2(id);
      res.json(fac);
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  // Create a facture by regrouping selected validated BLs
  app.post("/api/factures-v2/from-livraisons", isAuthenticated, async (req, res) => {
    try {
      const { factureNumber, date, commercial, livraisonIds } = req.body ?? {};
      if (!factureNumber) return res.status(400).json({ message: "Numéro de facture manquant." });
      if (!Array.isArray(livraisonIds) || livraisonIds.length === 0)
        return res.status(400).json({ message: "Sélectionnez au moins un Bon de Livraison." });
      const ids = livraisonIds.map((x: any) => Number(x)).filter((n: number) => Number.isFinite(n));
      const result = await storage.createFactureFromLivraisons({
        factureNumber, date, commercial: commercial ?? "", livraisonIds: ids,
      });
      res.status(201).json(result);
    } catch (e: any) { res.status(400).json({ message: e.message }); }
  });

  // -----------------------------
  // Reservations
  // -----------------------------

  app.get(api.reservations.list.path, isAuthenticated, async (_req, res) => {
    const rows = await storage.getReservations();
    res.json(rows);
  });

  app.post(api.reservations.create.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.reservations.create.input.parse(req.body);
      const row = await storage.createReservation(input);
      res.status(201).json(row);
    } catch (err: any) {
      res.status(400).json({ message: err.message });
    }
  });

  app.put(api.reservations.update.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    try {
      const input = api.reservations.update.input.parse(req.body);
      const row = await storage.updateReservation(id, input);
      res.json(row);
    } catch (err: any) {
      res.status(err.status || 400).json({ message: err.message });
    }
  });

  app.delete(api.reservations.delete.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    await storage.deleteReservation(id);
    res.status(204).send();
  });

  // -----------------------------
  // Orders (Commandes)
  // -----------------------------

  app.get(api.orders.list.path, isAuthenticated, async (_req, res) => {
    const rows = await storage.getOrders();
    res.json(rows);
  });

  app.post(api.orders.create.path, isAuthenticated, async (req, res) => {
    try {
      const input = api.orders.create.input.parse(req.body);
      const row = await storage.createOrder(input);
      res.status(201).json(row);
    } catch (err: any) {
      res.status(400).json({ message: err.message });
    }
  });

  app.put(api.orders.update.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    try {
      const input = api.orders.update.input.parse(req.body);
      const row = await storage.updateOrder(id, input);
      res.json(row);
    } catch (err: any) {
      res.status(err.status || 400).json({ message: err.message });
    }
  });

  app.delete(api.orders.delete.path, isAuthenticated, async (req, res) => {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
    await storage.deleteOrder(id);
    res.status(204).send();
  });

  // Backup routes — accessible to all authenticated users
  app.get("/api/backups", isAuthenticated, (_req, res) => {
    try {
      res.json(listBackups());
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.post("/api/backups/trigger", isAuthenticated, async (req, res) => {
    try {
      await generateAllBackups((msg, src) => console.log(`[${src ?? "backup"}] ${msg}`));
      // Create a notification for this backup action
      const userId = (req.user as any).id;
      await storage.createNotification({
        userId,
        action: "SAUVEGARDE",
        target: "Sauvegarde manuelle",
        details: "3 fichiers générés : Complète + Clients + Bons de Livraison",
      });
      res.json({ success: true, backups: listBackups() });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.get("/api/backups/download/:name", isAuthenticated, (req, res) => {
    try {
      const filePath = getBackupFilePath(req.params.name);
      if (!filePath) return res.status(404).json({ message: "Fichier introuvable" });
      const content = readFileSync(filePath, "utf8");
      res.setHeader("Content-Type", "application/sql");
      res.setHeader("Content-Disposition", `attachment; filename="${req.params.name}"`);
      res.send(content);
    } catch {
      res.status(404).json({ message: "Fichier introuvable" });
    }
  });

  // -----------------
  // Tarif (Product Prices)
  // -----------------

  app.get("/api/product-prices", isAuthenticated, async (req, res) => {
    try {
      const search = typeof req.query.search === "string" ? req.query.search : undefined;
      const rows = await storage.getProductPrices(search);
      res.json(rows);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.post("/api/product-prices/import", isAuthenticated, async (req, res) => {
    try {
      const { rows, replace } = req.body as { rows: { number: number; designation: string; prixVenteTTC: number }[]; replace?: boolean };
      if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ message: "Aucune donnée" });
      if (replace) await storage.deleteAllProductPrices();
      await storage.bulkUpsertProductPrices(rows);
      res.json({ imported: rows.length });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  app.delete("/api/product-prices", isAuthenticated, async (_req, res) => {
    try {
      await storage.deleteAllProductPrices();
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  });

  // ========================
  // STOCK / MOTO MANAGEMENT
  // ========================

  // Product Families
  app.get("/api/product-families", isAuthenticated, async (_req, res) => {
    try { res.json(await storage.getProductFamilies()); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.post("/api/product-families", isAuthenticated, async (req, res) => {
    try { res.json(await storage.createProductFamily(req.body)); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.patch("/api/product-families/:id", isAuthenticated, async (req, res) => {
    try { res.json(await storage.updateProductFamily(Number(req.params.id), req.body)); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.delete("/api/product-families/:id", isAuthenticated, async (req, res) => {
    try { await storage.deleteProductFamily(Number(req.params.id)); res.json({ success: true }); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  // Products
  app.get("/api/stock/products", isAuthenticated, async (req, res) => {
    try {
      const familyId = req.query.familyId ? Number(req.query.familyId) : undefined;
      const search = req.query.search as string | undefined;
      res.json(await storage.getProducts(familyId, search));
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.post("/api/stock/products", isAuthenticated, async (req, res) => {
    try { res.json(await storage.createProduct(req.body)); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.patch("/api/stock/products/:id", isAuthenticated, async (req, res) => {
    try { res.json(await storage.updateProduct(Number(req.params.id), req.body)); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.delete("/api/stock/products/:id", isAuthenticated, async (req, res) => {
    try { await storage.deleteProduct(Number(req.params.id)); res.json({ success: true }); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  // Product Serials
  app.get("/api/stock/serials", isAuthenticated, async (req, res) => {
    try {
      const productId = Number(req.query.productId);
      const available = req.query.available === "true";
      if (!productId) return res.status(400).json({ message: "productId requis" });
      const rows = available ? await storage.getAvailableSerials(productId) : await storage.getProductSerials(productId);
      res.json(rows);
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.post("/api/stock/serials/bulk", isAuthenticated, async (req, res) => {
    try { res.json(await storage.bulkCreateProductSerials(req.body)); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  // Receptions
  app.get("/api/receptions/next-number", isAuthenticated, async (_req, res) => {
    try { res.json({ bonNumber: await storage.nextReceptionNumber() }); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.get("/api/receptions", isAuthenticated, async (_req, res) => {
    try { res.json(await storage.getReceptions()); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.get("/api/receptions/:id", isAuthenticated, async (req, res) => {
    try {
      const r = await storage.getReception(Number(req.params.id));
      if (!r) return res.status(404).json({ message: "Non trouvé" });
      res.json(r);
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.post("/api/receptions", isAuthenticated, async (req, res) => {
    try {
      const { reception, lines, serialsPerLine } = req.body;
      const r = await storage.createReception(reception, lines, serialsPerLine);
      res.json(r);
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.patch("/api/receptions/:id", isManager, async (req, res) => {
    try {
      const r = await storage.updateReception(Number(req.params.id), req.body);
      res.json(r);
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.delete("/api/receptions/:id", isManager, async (req, res) => {
    try {
      await storage.deleteReception(Number(req.params.id));
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  // Livraisons (new BL system)
  app.get("/api/livraisons/next-number", isAuthenticated, async (_req, res) => {
    try { res.json({ bonNumber: await storage.nextLivraisonNumber() }); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.get("/api/livraisons/open-by-client", isAuthenticated, async (req, res) => {
    try {
      const clientId = req.query.clientId ? Number(req.query.clientId) : undefined;
      const clientName = typeof req.query.clientName === "string" ? req.query.clientName : undefined;
      const idClient = typeof req.query.idClient === "string" ? req.query.idClient : undefined;
      if (!clientId && !clientName && !idClient) return res.json([]);
      const rows = await storage.getOpenLivraisonsByClient({ clientId, clientName, idClient });
      res.json(rows);
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.get("/api/livraisons", isAuthenticated, async (_req, res) => {
    try { res.json(await storage.getLivraisons()); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.get("/api/livraisons/:id", isAuthenticated, async (req, res) => {
    try {
      const r = await storage.getLivraison(Number(req.params.id));
      if (!r) return res.status(404).json({ message: "Non trouvé" });
      res.json(r);
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.post("/api/livraisons", isAuthenticated, async (req, res) => {
    try { res.json(await storage.createLivraison(req.body)); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.patch("/api/livraisons/:id", isAuthenticated, async (req, res) => {
    try { res.json(await storage.updateLivraison(Number(req.params.id), req.body)); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.delete("/api/livraisons/:id", isAuthenticated, async (req, res) => {
    try { await storage.deleteLivraison(Number(req.params.id)); res.json({ success: true }); } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.post("/api/livraisons/:id/lines", isAuthenticated, async (req, res) => {
    try {
      const line = await storage.addLivraisonLine({ ...req.body, livraisonId: Number(req.params.id) });
      // PHASE 4: keep sales.total_to_pay aligned with the invoice line just added.
      if (line?.serialNumber) await syncSaleForChassis(line.serialNumber);
      res.json(line);
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.delete("/api/livraisons/lines/:lineId", isAuthenticated, async (req, res) => {
    try {
      const [line] = await db.select().from(livraisonLines).where(eq(livraisonLines.id, Number(req.params.lineId)));
      const serial = line?.serialNumber;
      await storage.removeLivraisonLine(Number(req.params.lineId));
      if (serial) await syncSaleForChassis(serial);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });
  app.post("/api/livraisons/:id/validate", isAuthenticated, async (req, res) => {
    try {
      await storage.validateLivraison(Number(req.params.id));
      // PHASE 4: sync every chassis on this validated BL.
      const lines = await db.select().from(livraisonLines).where(eq(livraisonLines.livraisonId, Number(req.params.id)));
      for (const l of lines) if (l.serialNumber) await syncSaleForChassis(l.serialNumber);
      res.json({ success: true });
    } catch (e: any) { res.status(500).json({ message: e.message }); }
  });

  // ============================================================
  // STATISTIQUES — Advanced analytics dashboard
  // ============================================================
  app.get("/api/statistiques", isAuthenticated, async (req, res) => {
    try {
      const result = await db.execute(sql`
        SELECT
          ps.id            AS serial_id,
          ps.serial_number AS chassis,
          ps.purchase_price,
          ps.status        AS stock_status,
          p.designation    AS designation,
          r.date           AS reception_date,
          l.date           AS livraison_date,
          l.client_name    AS livraison_client,
          l.facture_number AS livraison_facture_number,
          inv.invoice_total,
          inv.invoice_lines_count,
          inv.invoice_bon_number,
          inv.invoice_facture_number,
          s.id             AS sale_id,
          s.date           AS sale_date,
          s.total_to_pay,
          s.sell_price,
          s.price_source,
          s.advance,
          s.corrected_from_invoice,
          s.payments       AS payments_json,
          s.client_name    AS sale_client,
          s.client_type    AS client_type
        FROM product_serials ps
        LEFT JOIN products    p ON p.id = ps.product_id
        LEFT JOIN receptions  r ON r.id = ps.reception_id
        LEFT JOIN livraisons  l ON l.id = ps.livraison_id
        LEFT JOIN (
          SELECT
            ll.serial_number,
            SUM(ll.montant_ttc)                         AS invoice_total,
            COUNT(*)                                    AS invoice_lines_count,
            MAX(lv.bon_number)                          AS invoice_bon_number,
            MAX(NULLIF(lv.facture_number, ''))          AS invoice_facture_number
          FROM livraison_lines ll
          LEFT JOIN livraisons lv ON lv.id = ll.livraison_id
          WHERE ll.serial_number IS NOT NULL AND ll.serial_number <> ''
          GROUP BY ll.serial_number
        ) inv ON inv.serial_number = ps.serial_number
        LEFT JOIN sales       s ON s.chassis_number = ps.serial_number
      `);

      const rows: any[] = (result as any).rows ?? (result as any);

      // ---- Helpers ----
      const parseDate = (v: any): Date | null => {
        if (!v) return null;
        const str = String(v).trim();
        if (!str) return null;
        // dd/mm/yyyy
        const m1 = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        if (m1) {
          const [, d, mo, y] = m1;
          const dt = new Date(Number(y), Number(mo) - 1, Number(d));
          return isNaN(dt.getTime()) ? null : dt;
        }
        // yyyy-mm-dd
        const m2 = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
        if (m2) {
          const [, y, mo, d] = m2;
          const dt = new Date(Number(y), Number(mo) - 1, Number(d));
          return isNaN(dt.getTime()) ? null : dt;
        }
        const dt = new Date(str);
        return isNaN(dt.getTime()) ? null : dt;
      };

      const COLOR_KEYWORDS = [
        "NOIRE", "NOIR", "BLANC", "BLANCHE", "BLEUE", "BLEU",
        "ROUGE", "VERT", "VERTE", "JAUNE", "GRIS", "GRISE",
        "ORANGE", "ROSE", "VIOLET", "MARRON", "BEIGE",
        "PISTACHE", "CARBONE", "CARBON", "CIEL",
      ];
      const extractColor = (designation: string): string => {
        if (!designation) return "Non spécifié";
        const upper = designation.toUpperCase();
        const found = COLOR_KEYWORDS.filter(c => upper.includes(c));
        return found.length ? found.join(" ") : "Non spécifié";
      };
      const extractModel = (designation: string): string => {
        if (!designation) return "Inconnu";
        // Take first 1-2 words before any color
        const upper = designation.toUpperCase();
        const tokens = upper.split(/\s+/);
        const out: string[] = [];
        for (const t of tokens) {
          if (COLOR_KEYWORDS.includes(t)) break;
          out.push(t);
        }
        return out.length ? out.join(" ") : tokens.slice(0, 2).join(" ");
      };

      const sumPaymentsPaid = (payments: any): number => {
        if (!payments || typeof payments !== "object") return 0;
        let total = 0;
        for (const k of Object.keys(payments)) {
          const p = payments[k];
          if (p && p.isPaid) total += Number(p.amount ?? 0);
        }
        return total;
      };

      // ---- Filters ----
      const fromStr = (req.query.from as string | undefined) || "";
      const toStr = (req.query.to as string | undefined) || "";
      const filterModel = ((req.query.model as string | undefined) || "").toUpperCase();
      const filterColor = ((req.query.color as string | undefined) || "").toUpperCase();
      const deadStockDays = Math.max(1, Number(req.query.deadDays ?? 30));
      const lowProfitThreshold = Math.max(0, Number(req.query.lowProfit ?? 200));
      const fromDate = fromStr ? parseDate(fromStr) : null;
      const toDate = toStr ? parseDate(toStr) : null;

      // ---- Build moto records ----
      // 🔴 SELL PRICE SOURCE (BUSINESS RULE):
      //   1. PRIMARY: invoice total (livraison_lines.montant_ttc, summed by serial_number)
      //              — this is the facture / bon de livraison client.
      //   2. FALLBACK: sales.total_to_pay (legacy "Sales" dashboard sell price)
      //   When both exist and differ → trust the invoice and flag inconsistency.
      //   Stock data and purchase price are NEVER used as sell price.
      // Phase 8 brief: invoice is the ONLY allowed price source.
      // - "invoice" : sale has a facture/BL → counted in revenue/profit
      // - "pending" : sale exists but no invoice yet → EXCLUDED from stats
      // - "none"    : no sale (still in stock)
      type PriceSource = "invoice" | "pending" | "none";
      type MotoRec = {
        chassis: string;
        designation: string;
        model: string;
        color: string;
        purchasePrice: number;
        sellPrice: number;
        priceSource: PriceSource;
        invoiceTotal: number | null;
        salesTotal: number | null;
        invoiceRef: string | null;
        priceMismatch: boolean;
        priceDiff: number;
        advance: number;
        paid: number;
        remaining: number;
        receptionDate: Date | null;
        saleDate: Date | null;
        timeToSellDays: number | null;
        stockStatus: string;
        client: string;
        clientType: string;
        isSold: boolean;
        paymentStatus: "paid" | "credit" | "partial" | "none";
        hasFinancials: boolean;
        saleId: number | null;
        correctedFromInvoice: boolean;
        // PHASE 6 — severity bucket (none < tolerance, low ≤ 50, med ≤ 500, high > 500)
        severity: "none" | "low" | "med" | "high";
      };

      const PRICE_TOLERANCE = 0.5; // TND — diffs ≤ this are considered equal (rounding)

      const motos: MotoRec[] = rows.map((r: any) => {
        const designation = r.designation || "";
        const model = extractModel(designation);
        const color = extractColor(designation);
        const purchasePrice = Number(r.purchase_price ?? 0);

        // Phase 8 brief: invoice is the ONLY price source. No fallback to sales.
        // - "invoice"  → sell_price = invoice.total
        // - "pending"  → no invoice yet, EXCLUDED from revenue/profit/stats
        // - "none"     → no sale at all (still in stock)
        const invoiceRaw = r.invoice_total;
        const invoiceTotal = invoiceRaw != null ? Number(invoiceRaw) : null;
        const salesRaw = r.total_to_pay;
        const salesTotal = salesRaw != null && Number(salesRaw) > 0 ? Number(salesRaw) : null;
        const dbPriceSource: string | null = r.price_source ?? null;
        const hasSale = r.sale_id != null;

        let sellPrice = 0;
        let priceSource: PriceSource = "none";
        if (invoiceTotal != null && invoiceTotal > 0) {
          sellPrice = invoiceTotal;
          priceSource = "invoice";
        } else if (hasSale) {
          // Sale exists but no invoice → pending. NOT counted as sold.
          sellPrice = 0;
          priceSource = "pending";
        }

        // After backfill, sales.total_to_pay is kept aligned with the invoice.
        // Any remaining gap > tolerance is reported in the prices tab.
        const priceDiff = invoiceTotal != null && salesTotal != null
          ? Math.round((invoiceTotal - salesTotal) * 100) / 100
          : 0;
        const priceMismatch = invoiceTotal != null
          && salesTotal != null
          && Math.abs(priceDiff) > PRICE_TOLERANCE;

        const invoiceRef = r.invoice_facture_number || r.invoice_bon_number || r.livraison_facture_number || null;

        const advance = Number(r.advance ?? 0);
        const paid = advance + sumPaymentsPaid(r.payments_json);
        const remaining = Math.max(0, sellPrice - paid);
        const receptionDate = parseDate(r.reception_date);
        const saleDate = parseDate(r.sale_date) || parseDate(r.livraison_date);
        const isSold = r.stock_status === "delivered" || !!saleDate;
        let timeToSellDays: number | null = null;
        if (receptionDate && saleDate) {
          timeToSellDays = Math.round((saleDate.getTime() - receptionDate.getTime()) / 86400000);
          if (timeToSellDays < 0) timeToSellDays = 0;
        }
        let paymentStatus: MotoRec["paymentStatus"] = "none";
        if (sellPrice > 0) {
          if (paid >= sellPrice) paymentStatus = "paid";
          else if (paid <= 0) paymentStatus = "credit";
          else paymentStatus = "partial";
        }
        // PHASE 6 — severity bucket from absolute price diff
        let severity: MotoRec["severity"] = "none";
        if (priceMismatch) {
          const abs = Math.abs(priceDiff);
          if (abs > 500) severity = "high";
          else if (abs >= 50) severity = "med";
          else severity = "low";
        }
        return {
          chassis: r.chassis || "",
          designation,
          model,
          color,
          purchasePrice,
          sellPrice,
          priceSource,
          invoiceTotal,
          salesTotal,
          invoiceRef,
          priceMismatch,
          priceDiff,
          advance,
          paid,
          remaining,
          receptionDate,
          saleDate,
          timeToSellDays,
          stockStatus: r.stock_status || "",
          client: r.sale_client || r.livraison_client || "",
          clientType: r.client_type || "",
          isSold,
          paymentStatus,
          hasFinancials: sellPrice > 0,
          saleId: r.sale_id != null ? Number(r.sale_id) : null,
          correctedFromInvoice: r.corrected_from_invoice === true,
          severity,
        };
      });

      // ---- Apply filters ----
      const filtered = motos.filter(m => {
        if (filterModel && !m.model.includes(filterModel)) return false;
        if (filterColor && !m.color.includes(filterColor)) return false;
        if (fromDate || toDate) {
          // For sold motos use saleDate, for unsold use receptionDate
          const ref = m.saleDate || m.receptionDate;
          if (!ref) return false;
          if (fromDate && ref < fromDate) return false;
          if (toDate && ref > toDate) return false;
        }
        return true;
      });

      const sold = filtered.filter(m => m.isSold && m.hasFinancials);
      const inStock = filtered.filter(m => m.stockStatus === "available");

      // ---- KPI: sales velocity ----
      const ttsDays = sold.map(m => m.timeToSellDays).filter((x): x is number => x !== null);
      const avgTts = ttsDays.length ? ttsDays.reduce((a, b) => a + b, 0) / ttsDays.length : 0;
      const sortedTts = [...ttsDays].sort((a, b) => a - b);
      const medianTts = sortedTts.length
        ? sortedTts.length % 2 === 0
          ? (sortedTts[sortedTts.length / 2 - 1] + sortedTts[sortedTts.length / 2]) / 2
          : sortedTts[Math.floor(sortedTts.length / 2)]
        : 0;
      const fastestTts = sortedTts.length ? sortedTts[0] : 0;
      const slowestTts = sortedTts.length ? sortedTts[sortedTts.length - 1] : 0;

      // ---- Profitability ----
      const profitsArr = sold.map(m => m.sellPrice - m.purchasePrice);
      const totalProfit = profitsArr.reduce((a, b) => a + b, 0);
      const avgProfit = profitsArr.length ? totalProfit / profitsArr.length : 0;
      const motoRevenue = sold.reduce((acc, m) => acc + m.sellPrice, 0);
      const totalCost = sold.reduce((acc, m) => acc + m.purchasePrice, 0);
      const motoCollected = sold.reduce((acc, m) => acc + m.paid, 0);
      const totalOutstanding = sold.reduce((acc, m) => acc + m.remaining, 0);

      // Phase 9 brief: accessories (sales without chassis) live outside the
      // product_serials universe. Pull their totals separately and fold them
      // into revenue / collected. Their price comes from sales.sell_price
      // (manual input), never from an invoice.
      const accRes = await db.execute(sql`
        SELECT
          COUNT(*)::int                                AS count,
          COALESCE(SUM(sell_price), 0)::int            AS revenue,
          COALESCE(SUM(advance), 0)::int               AS advance_sum
        FROM sales
        WHERE product_type = 'accessory' AND price_source = 'sale'
      `);
      const accRow: any = ((accRes as any).rows ?? (accRes as any))?.[0] ?? {};
      const accessoryRevenue = Number(accRow.revenue ?? 0);
      const accessoryCount = Number(accRow.count ?? 0);
      const accessoryAdvance = Number(accRow.advance_sum ?? 0);
      const totalRevenue = motoRevenue + accessoryRevenue;
      const totalCollected = motoCollected + accessoryAdvance;
      const avgDepositPct = sold.length
        ? (sold.reduce((acc, m) => acc + (m.sellPrice > 0 ? m.advance / m.sellPrice : 0), 0) / sold.length) * 100
        : 0;

      // ---- By model ----
      const byModelMap = new Map<string, { count: number; revenue: number; profit: number; cost: number; ttsList: number[] }>();
      sold.forEach(m => {
        const key = m.model || "Inconnu";
        const cur = byModelMap.get(key) ?? { count: 0, revenue: 0, profit: 0, cost: 0, ttsList: [] };
        cur.count += 1;
        cur.revenue += m.sellPrice;
        cur.profit += m.sellPrice - m.purchasePrice;
        cur.cost += m.purchasePrice;
        if (m.timeToSellDays != null) cur.ttsList.push(m.timeToSellDays);
        byModelMap.set(key, cur);
      });
      const byModel = Array.from(byModelMap.entries()).map(([model, v]) => ({
        model,
        count: v.count,
        revenue: v.revenue,
        profit: v.profit,
        avgProfit: v.count ? v.profit / v.count : 0,
        avgTimeToSell: v.ttsList.length ? v.ttsList.reduce((a, b) => a + b, 0) / v.ttsList.length : null,
      })).sort((a, b) => b.count - a.count);

      const mostProfitableModel = byModel.length ? [...byModel].sort((a, b) => b.profit - a.profit)[0] : null;
      const leastProfitableModel = byModel.length ? [...byModel].sort((a, b) => a.profit - b.profit)[0] : null;

      // ---- By color ----
      const byColorMap = new Map<string, { count: number; ttsList: number[]; profit: number }>();
      sold.forEach(m => {
        const key = m.color || "Non spécifié";
        const cur = byColorMap.get(key) ?? { count: 0, ttsList: [], profit: 0 };
        cur.count += 1;
        cur.profit += m.sellPrice - m.purchasePrice;
        if (m.timeToSellDays != null) cur.ttsList.push(m.timeToSellDays);
        byColorMap.set(key, cur);
      });
      const byColor = Array.from(byColorMap.entries()).map(([color, v]) => ({
        color,
        count: v.count,
        profit: v.profit,
        avgTimeToSell: v.ttsList.length ? v.ttsList.reduce((a, b) => a + b, 0) / v.ttsList.length : null,
      })).sort((a, b) => b.count - a.count);

      const fastestColors = [...byColor]
        .filter(c => c.avgTimeToSell != null)
        .sort((a, b) => (a.avgTimeToSell! - b.avgTimeToSell!))
        .slice(0, 5);

      // ---- Payment behavior ----
      const paidCount = sold.filter(m => m.paymentStatus === "paid").length;
      const creditCount = sold.filter(m => m.paymentStatus === "credit").length;
      const partialCount = sold.filter(m => m.paymentStatus === "partial").length;
      const totalSoldCount = sold.length || 1;
      const paymentDistribution = [
        { name: "Payé", value: paidCount, pct: (paidCount / totalSoldCount) * 100 },
        { name: "Crédit", value: creditCount, pct: (creditCount / totalSoldCount) * 100 },
        { name: "Partiel", value: partialCount, pct: (partialCount / totalSoldCount) * 100 },
      ];

      // High outstanding clients
      const clientOutstandingMap = new Map<string, number>();
      sold.forEach(m => {
        if (m.remaining > 0 && m.client) {
          clientOutstandingMap.set(m.client, (clientOutstandingMap.get(m.client) ?? 0) + m.remaining);
        }
      });
      const topOutstandingClients = Array.from(clientOutstandingMap.entries())
        .map(([client, outstanding]) => ({ client, outstanding }))
        .sort((a, b) => b.outstanding - a.outstanding)
        .slice(0, 10);

      // ---- Stock intelligence ----
      const allStockCount = filtered.length;
      const availableCount = filtered.filter(m => m.stockStatus === "available").length;
      const soldCountTotal = filtered.filter(m => m.stockStatus === "delivered").length;
      const returnedCount = filtered.filter(m => m.stockStatus === "returned").length;
      const totalPurchased = filtered.length;
      const turnover = totalPurchased ? soldCountTotal / totalPurchased : 0;

      const now = new Date();
      const deadStock = inStock
        .filter(m => m.receptionDate)
        .map(m => ({
          chassis: m.chassis,
          designation: m.designation,
          model: m.model,
          color: m.color,
          purchasePrice: m.purchasePrice,
          receptionDate: m.receptionDate!.toISOString().slice(0, 10),
          daysInStock: Math.round((now.getTime() - m.receptionDate!.getTime()) / 86400000),
        }))
        .filter(m => m.daysInStock > deadStockDays)
        .sort((a, b) => b.daysInStock - a.daysInStock);

      // ---- Trends (monthly) ----
      const monthMap = new Map<string, { revenue: number; profit: number; count: number }>();
      sold.forEach(m => {
        if (!m.saleDate) return;
        const key = `${m.saleDate.getFullYear()}-${String(m.saleDate.getMonth() + 1).padStart(2, "0")}`;
        const cur = monthMap.get(key) ?? { revenue: 0, profit: 0, count: 0 };
        cur.revenue += m.sellPrice;
        cur.profit += m.sellPrice - m.purchasePrice;
        cur.count += 1;
        monthMap.set(key, cur);
      });
      const trends = Array.from(monthMap.entries())
        .map(([month, v]) => ({ month, ...v }))
        .sort((a, b) => a.month.localeCompare(b.month));

      // Growth rate (last vs prev)
      let growthRate: number | null = null;
      if (trends.length >= 2) {
        const prev = trends[trends.length - 2].revenue;
        const last = trends[trends.length - 1].revenue;
        growthRate = prev > 0 ? ((last - prev) / prev) * 100 : null;
      }

      // ---- Price source breakdown & inconsistencies ----
      const priceSourceCounts = sold.reduce(
        (acc, m) => { acc[m.priceSource] = (acc[m.priceSource] ?? 0) + 1; return acc; },
        { invoice: 0, sales: 0, none: 0 } as Record<PriceSource, number>,
      );
      const priceMismatches = sold
        .filter(m => m.priceMismatch)
        .map(m => ({
          chassis: m.chassis,
          designation: m.designation,
          model: m.model,
          color: m.color,
          invoiceTotal: m.invoiceTotal,
          salesTotal: m.salesTotal,
          diff: m.priceDiff,
          invoiceRef: m.invoiceRef,
          client: m.client,
          saleDate: m.saleDate ? m.saleDate.toISOString().slice(0, 10) : null,
          usedPrice: m.sellPrice,
          usedSource: m.priceSource,
          saleId: m.saleId,
          severity: m.severity,
          correctedFromInvoice: m.correctedFromInvoice,
        }))
        .sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
      const totalAbsDiff = priceMismatches.reduce((acc, p) => acc + Math.abs(p.diff), 0);

      // ---- Alerts ----
      const alerts: { level: "warning" | "danger"; type: string; title: string; detail: string }[] = [];
      if (priceMismatches.length > 0) alerts.push({
        level: priceMismatches.length > 5 ? "danger" : "warning",
        type: "price_inconsistency",
        title: `${priceMismatches.length} incohérence(s) de prix Facture vs Vente`,
        detail: `Écart total ${Math.round(totalAbsDiff).toLocaleString("fr-FR")} TND — la facture (BL) prévaut`,
      });
      // Phase 8 brief: pending sales are excluded from revenue/profit. Count
      // them from sales directly because some pending sales have a missing or
      // unknown chassis (they wouldn't appear in product_serials).
      const pendingRes = await db.execute(sql`
        SELECT COUNT(*)::int AS n FROM sales WHERE price_source = 'pending'
      `);
      const pendingRows: any[] = (pendingRes as any).rows ?? (pendingRes as any);
      const pendingCount = Number(pendingRows?.[0]?.n ?? 0);
      if (pendingCount > 0) alerts.push({
        level: "warning",
        type: "pending_invoice",
        title: `${pendingCount} vente(s) en attente de facture`,
        detail: "Prix non défini — créer le bon de livraison client pour finaliser le prix",
      });
      const slowMoving = byModel.filter(b => b.avgTimeToSell != null && b.avgTimeToSell > 90 && b.count >= 2);
      slowMoving.forEach(b => alerts.push({
        level: "warning",
        type: "slow_moving",
        title: `Modèle lent: ${b.model}`,
        detail: `Moyenne ${Math.round(b.avgTimeToSell!)} j pour vendre (${b.count} ventes)`,
      }));
      const lowMargin = sold.filter(m => (m.sellPrice - m.purchasePrice) < lowProfitThreshold && m.purchasePrice > 0);
      if (lowMargin.length > 0) alerts.push({
        level: "warning",
        type: "low_margin",
        title: `${lowMargin.length} ventes à faible marge`,
        detail: `Marge < ${lowProfitThreshold} TND`,
      });
      if (totalOutstanding > 0) alerts.push({
        level: totalOutstanding > totalRevenue * 0.3 ? "danger" : "warning",
        type: "credit_exposure",
        title: "Exposition au crédit",
        detail: `${Math.round(totalOutstanding).toLocaleString("fr-FR")} TND impayés`,
      });
      if (deadStock.length > 0) alerts.push({
        level: deadStock.length > 5 ? "danger" : "warning",
        type: "dead_stock",
        title: `${deadStock.length} motos en stock dormant`,
        detail: `> ${deadStockDays} jours sans vente`,
      });

      // ---- Detail rows for table / drill-down ----
      const details = sold.map(m => ({
        chassis: m.chassis,
        designation: m.designation,
        model: m.model,
        color: m.color,
        purchasePrice: m.purchasePrice,
        sellPrice: m.sellPrice,
        priceSource: m.priceSource,
        invoiceTotal: m.invoiceTotal,
        salesTotal: m.salesTotal,
        invoiceRef: m.invoiceRef,
        priceMismatch: m.priceMismatch,
        priceDiff: m.priceDiff,
        profit: m.sellPrice - m.purchasePrice,
        receptionDate: m.receptionDate ? m.receptionDate.toISOString().slice(0, 10) : null,
        saleDate: m.saleDate ? m.saleDate.toISOString().slice(0, 10) : null,
        timeToSellDays: m.timeToSellDays,
        client: m.client,
        clientType: m.clientType,
        paid: m.paid,
        remaining: m.remaining,
        paymentStatus: m.paymentStatus,
      })).sort((a, b) => (b.saleDate ?? "").localeCompare(a.saleDate ?? ""));

      res.json({
        filters: {
          from: fromStr || null,
          to: toStr || null,
          model: filterModel || null,
          color: filterColor || null,
          deadDays: deadStockDays,
          lowProfit: lowProfitThreshold,
        },
        kpis: {
          totalMotosTracked: filtered.length,
          totalSold: sold.length,
          totalRevenue,
          totalCost,
          totalProfit,
          avgProfit,
          totalCollected,
          totalOutstanding,
          cashVsCreditRatio: totalRevenue ? totalCollected / totalRevenue : 0,
          avgDepositPct,
          avgTimeToSell: avgTts,
          medianTimeToSell: medianTts,
          fastestSale: fastestTts,
          slowestSale: slowestTts,
          growthRate,
        },
        stock: {
          total: allStockCount,
          available: availableCount,
          sold: soldCountTotal,
          returned: returnedCount,
          turnover,
          deadStockCount: deadStock.length,
          deadStock: deadStock.slice(0, 50),
        },
        profitability: {
          byModel,
          mostProfitable: mostProfitableModel,
          leastProfitable: leastProfitableModel,
        },
        colors: {
          all: byColor,
          fastest: fastestColors,
        },
        payments: {
          distribution: paymentDistribution,
          topOutstandingClients,
        },
        trends,
        alerts,
        priceSources: {
          fromInvoice: priceSourceCounts.invoice,
          fromSales: priceSourceCounts.sales,
          missing: priceSourceCounts.none,
          mismatchCount: priceMismatches.length,
          mismatchTotalDiff: Math.round(totalAbsDiff * 100) / 100,
        },
        priceInconsistencies: priceMismatches.slice(0, 100),
        details,
      });
    } catch (e: any) {
      console.error("/api/statistiques error:", e);
      res.status(500).json({ message: e.message });
    }
  });

  // Seed Data
  await seedDatabase();

  return httpServer;
}

async function seedDatabase() {
  // Seed users if they don't exist
  const karim = await storage.getUserByUsername("Karim");
  if (!karim) {
    console.log("Seeding user: Karim");
    await storage.createUser({
      username: "Karim",
      role: "manager"
    });
  }

  const yassin = await storage.getUserByUsername("Yassin");
  if (!yassin) {
    console.log("Seeding user: Yassin");
    await storage.createUser({
      username: "Yassin",
      role: "staff"
    });
  }

  // Seed sales if none exist
  const existingSales = await storage.getSales();
  if (existingSales.length === 0) {
    console.log("Seeding database with initial sales data...");
    
    const samplePaymentSchedule: Record<string, { amount: number, isPaid: boolean }> = {};
    
    // Simulate some payments
    PAYMENT_MONTHS.forEach((month, index) => {
      // First 3 months paid
      if (index < 3) {
        samplePaymentSchedule[month] = { amount: 500, isPaid: true };
      } else {
        samplePaymentSchedule[month] = { amount: 500, isPaid: false };
      }
    });

    await storage.createSale({
      invoiceNumber: "25/000001",
      date: "16/06/2025",
      designation: "PISTA VCX NOIRE NOIRE",
      clientType: "B2C",
      clientName: "Mr ZIED BOUAFIA",
      chassisNumber: "LCS4BGN60S1E00784",
      registrationNumber: "72925 DN",
      grayCardStatus: "Récupérée",
      totalToPay: 7000,
      advance: 2000,
      payments: samplePaymentSchedule
    });

    await storage.createSale({
      invoiceNumber: "25/000002",
      date: "17/06/2025",
      designation: "GHOST V7 124CC BLEUE JAUNE",
      clientType: "B2C",
      clientName: "Mr MED MAROUEN EL HAJRI",
      chassisNumber: "LEHTCJ015RRM00155",
      registrationNumber: "58968 DN",
      grayCardStatus: "A Déposer",
      totalToPay: 8500,
      advance: 1500,
      payments: {} // No payments set up yet
    });
  }

  // Seed oil sales if empty
  const existingOilSales = await storage.getOilSales();
  if (existingOilSales.length === 0) {
    console.log("Seeding oil module with initial data...");
    const oilSeed: InsertOilSale[] = [
      { date: "2026-02-23", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "Kilani" },
      { date: "2025-07-15", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "WAHID" },
      { date: "2025-07-16", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "ANAS", client: "" },
      { date: "2025-07-20", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "KARIM", client: "WAHID" },
      { date: "2025-07-28", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "KARIM", client: "ANAS" },
      { date: "2025-07-30", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "" },
      { date: "2025-07-29", huile10w40: 0, huile20w50: 2, prix: 36, encaissement: "ANAS", client: "HM+KR" },
      { date: "2025-07-31", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "BASSEM", client: "Abdelkader" },
      { date: "2025-08-02", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "ANAS", client: "???" },
      { date: "2025-08-05", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "ANAS", client: "KARIM" },
      { date: "2025-08-13", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "KARIM", client: "HASSEN" },
      { date: "2025-08-16", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "Ghassen" },
      { date: "2025-08-18", huile10w40: 0, huile20w50: 2, prix: 36, encaissement: "KARIM", client: "" },
      { date: "2025-08-19", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "KARIM", client: "" },
      { date: "2025-08-20", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "" },
      { date: "2025-08-21", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "ANAS", client: "" },
      { date: "2025-08-27", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "ANAS", client: "Jlassi" },
      { date: "2025-09-01", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "ANAS", client: "Bilel" },
      { date: "2025-09-03", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "ANAS", client: "Adem" },
      { date: "2025-09-08", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "BASSEM", client: "??" },
      { date: "2025-09-10", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "WAEL" },
      { date: "2025-09-15", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "WAEL" },
      { date: "2025-09-18", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "BASSEM", client: "IBRAHIM" },
      { date: "2025-09-19", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "" },
      { date: "2025-09-19", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "KARIM", client: "ABDERAZEK" },
      { date: "2025-09-23", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "BASSEM", client: "YOSRI" },
      { date: "2025-09-25", huile10w40: 1, huile20w50: 0, prix: 20, encaissement: "KARIM", client: "" },
      { date: "2025-09-30", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "BASSEM", client: "" },
      { date: "2025-10-02", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "" },
      { date: "2025-10-06", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "KARIM", client: "" },
      { date: "2025-10-07", huile10w40: 0, huile20w50: 1, prix: 20, encaissement: "KARIM", client: "" },
      { date: "2025-10-16", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "Beb Hssine" },
      { date: "2025-10-31", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "BASSEM", client: "13" },
      { date: "2025-11-01", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "SADOK" },
      { date: "2025-11-06", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "KARIM", client: "SKANDER" },
      { date: "2025-11-11", huile10w40: 0, huile20w50: 1, prix: 20, encaissement: "BASSEM", client: "" },
      { date: "2025-11-19", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "BASSEM", client: "" },
      { date: "2025-11-21", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "" },
      { date: "2025-11-25", huile10w40: 1, huile20w50: 0, prix: 20, encaissement: "KARIM", client: "" },
      { date: "2025-11-29", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "" },
      { date: "2025-12-08", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "KARIM", client: "" },
      { date: "2025-12-09", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "KARIM", client: "ZIED" },
      { date: "2025-12-11", huile10w40: 0, huile20w50: 1, prix: 19, encaissement: "KARIM", client: "" },
      { date: "2025-12-12", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "BASSEM", client: "" },
      { date: "2025-12-16", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "BASSEM", client: "" },
      { date: "2025-12-18", huile10w40: 1, huile20w50: 0, prix: 20, encaissement: "KARIM", client: "" },
      { date: "2025-12-19", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "" },
      { date: "2025-12-20", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "BASSEM", client: "" },
      { date: "2025-12-20", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "BASSEM", client: "" },
      { date: "2025-12-22", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "BASSEM", client: "" },
      { date: "2025-12-30", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "BASSEM", client: "" },
      { date: "2026-01-02", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "" },
      { date: "2026-01-05", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "" },
      { date: "2026-01-08", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "" },
      { date: "2026-01-10", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "" },
      { date: "2026-01-13", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "" },
      { date: "2026-01-16", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "Adam BEN HSIN" },
      { date: "2026-01-21", huile10w40: 0, huile20w50: 1, prix: 20, encaissement: "KARIM", client: "LARIANI" },
      { date: "2026-01-26", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "Ramzi BALOUTI" },
      { date: "2026-01-26", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "" },
      { date: "2026-02-02", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "YASSIN", client: "" },
      { date: "2026-02-02", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "Ali" },
      { date: "2026-02-04", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "wael" },
      { date: "2026-02-05", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "Adam BEN HSIN" },
      { date: "2026-02-06", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "KARIM", client: "SABER HR" },
      { date: "2026-02-09", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "Sami" },
      { date: "2026-02-09", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "Abdeslem" },
      { date: "2026-02-14", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "YASSIN", client: "Adam" },
      { date: "2026-02-14", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "KARIM", client: "Skander" },
      { date: "2026-02-16", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "YASSIN", client: "Saber Hr" },
      { date: "2026-02-16", huile10w40: 1, huile20w50: 0, prix: 18, encaissement: "YASSIN", client: "Amir kirat" },
      { date: "2026-02-16", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "KARIM", client: "Zied Mlawah" },
      { date: "2026-02-17", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "abdlkader hedfi" },
      { date: "2026-02-17", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "choaaib" },
      { date: "2026-02-18", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "Ramzi ballouti" },
      { date: "2026-02-20", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "Hazem Aalayet" },
      { date: "2026-02-23", huile10w40: 0, huile20w50: 1, prix: 18, encaissement: "YASSIN", client: "Yacin Allagui" },
    ];
    await storage.seedOilSales(oilSeed);
  }

  // Seed helmet sales if empty
  const existingHelmetSales = await storage.getHelmetSales();
  if (existingHelmetSales.length === 0) {
    console.log("Seeding helmets module with initial data...");
    const helmetSeed: InsertHelmetSale[] = [
      {
        numeroFacture: "25/000081",
        date: "2025-11-17",
        designation: "CASQUE LS2 AIRFLOW MATT-Taille XXL",
        typeClient: "B2B",
        nomPrenom: "STE AKRAM DE COMMERCE ET SERVICES",
        quantite: 1,
        montant: 385,
      },
      {
        numeroFacture: "25/000082",
        date: "2025-11-17",
        designation: "CASQUE LS2 AIRFLOW GLOSS -Taille L",
        typeClient: "B2C",
        nomPrenom: "Skander SHILI",
        quantite: 1,
        montant: 100,
      },
      {
        numeroFacture: "25/000087",
        date: "2025-11-25",
        designation: "CASQUE LS2 AIRFLOW MATT-Taille L",
        typeClient: "B2C",
        nomPrenom: "Zaid BAILI",
        quantite: 1,
        montant: 350,
      },
      {
        numeroFacture: "25/000089",
        date: "2025-12-09",
        designation: "CASQUE LS2 AIRFLOW GLOSS -Taille L",
        typeClient: "B2C",
        nomPrenom: "Mohamed RAYEN MATHLOUTHI",
        quantite: 1,
        montant: 385,
      },
      {
        numeroFacture: "25/000094",
        date: "2025-12-20",
        designation: "CASQUE LS2 AIRFLOW MATT-Taille M",
        typeClient: "B2C",
        nomPrenom: "Moataz BOUAADILA",
        quantite: 1,
        montant: 375,
      },
      {
        numeroFacture: "26/000002",
        date: "2026-01-02",
        designation: "CASQUE MT Taille M MATT",
        typeClient: "B2C",
        nomPrenom: "Skander SHILI",
        quantite: 1,
        montant: 275,
      },
      {
        numeroFacture: "07",
        date: "2026-02-07",
        designation: "CASQUE TNL Gris-Taille XL",
        typeClient: "B2C",
        nomPrenom: "Mohamed Ali NASRALLAH",
        quantite: 1,
        montant: 140,
      },
      {
        numeroFacture: "11",
        date: "2026-02-11",
        designation: "Casque TNL Black Taille L",
        typeClient: "B2B",
        nomPrenom: "Charef Eddin ALAAMRI",
        quantite: 1,
        montant: 148,
      },
      {
        numeroFacture: "14",
        date: "2026-02-14",
        designation: "Casque TNL Noir Taille XL",
        typeClient: "B2B",
        nomPrenom: "Dhia Bouaadila",
        quantite: 1,
        montant: 148,
      },
      {
        numeroFacture: "26/000021",
        date: "2026-02-16",
        designation: "CASQUE TNL Gris-Taille L",
        typeClient: "B2B",
        nomPrenom: "Hazem BEN AALAYET",
        quantite: 1,
        montant: 148,
      },
    ];
    await storage.seedHelmetSales(helmetSeed);
  }

  // Seed product prices if empty
  const existingPrices = await storage.getProductPrices();
  if (existingPrices.length === 0) {
    console.log("Seeding product prices with initial data...");
    await storage.bulkUpsertProductPrices([
      { number: 1, designation: "BAVETTE BOOSTER 2004 TAIWAN", prixVenteTTC: 9.261 },
      { number: 2, designation: "AFFICHEUR DE TEMPERATURE+HORLOGE SC", prixVenteTTC: 9.959 },
      { number: 3, designation: "AFFICHEUR DE VITESSE POWER 110", prixVenteTTC: 3.792 },
      { number: 4, designation: "AILES COLORE GHOST V7", prixVenteTTC: 169.000 },
      { number: 5, designation: "AILES JLM 110 BLEU", prixVenteTTC: 40.665 },
      { number: 6, designation: "AILES JLM 110 GRIS", prixVenteTTC: 40.665 },
      { number: 7, designation: "AILES JLM 110 ORIGINE", prixVenteTTC: 40.665 },
      { number: 8, designation: "ALARME POUR MOTO", prixVenteTTC: 27.783 },
      { number: 9, designation: "AMORTISSEUR GHOST V7", prixVenteTTC: 183.000 },
      { number: 10, designation: "AMORTISSEUR NITRO 320mm", prixVenteTTC: 32.101 },
    ]);
  }

  // Seed saddle sales if empty (need purchases first for stock)
  const existingSaddleSales = await storage.getSaddleSales();
  if (existingSaddleSales.length === 0) {
    console.log("Seeding saddles module with initial data...");
    // Add initial purchase for stock
    await storage.createSaddlePurchase({ date: "2025-08-01", tailleXl: 50, tailleXxl: 50, fournisseur: "Initial", prix: 0 });
    const saddleSeed: InsertSaddleSale[] = [
      { date: "2025-09-01", tailleXl: 1, tailleXxl: 0, prix: 15, encaissement: "ANAS", client: "Khmais" },
      { date: "2025-09-02", tailleXl: 0, tailleXxl: 1, prix: 15, encaissement: "ANAS", client: "Hmaida" },
      { date: "2025-09-10", tailleXl: 1, tailleXxl: 0, prix: 0, encaissement: "KARIM", client: "KASDAOUI" },
      { date: "2025-09-20", tailleXl: 1, tailleXxl: 0, prix: 15, encaissement: "KARIM", client: "" },
      { date: "2025-09-23", tailleXl: 2, tailleXxl: 0, prix: 0, encaissement: "KARIM", client: "" },
      { date: "2025-10-06", tailleXl: 0, tailleXxl: 1, prix: 0, encaissement: "KARIM", client: "" },
      { date: "2025-11-27", tailleXl: 0, tailleXxl: 1, prix: 15, encaissement: "KARIM", client: "" },
      { date: "2025-12-05", tailleXl: 0, tailleXxl: 1, prix: 15, encaissement: "BASSEM", client: "" },
      { date: "2025-12-09", tailleXl: 0, tailleXxl: 1, prix: 15, encaissement: "KARIM", client: "" },
      { date: "2025-12-09", tailleXl: 0, tailleXxl: 1, prix: 15, encaissement: "KARIM", client: "ZIED" },
      { date: "2026-01-14", tailleXl: 1, tailleXxl: 0, prix: 15, encaissement: "YASSIN", client: "" },
      { date: "2026-01-22", tailleXl: 0, tailleXxl: 1, prix: 15, encaissement: "YASSIN", client: "SHILI" },
      { date: "2026-02-02", tailleXl: 1, tailleXxl: 0, prix: 15, encaissement: "YASSIN", client: "ALI" },
    ];
    await storage.seedSaddleSales(saddleSeed);
  }
}
