import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { insertSaleSchema, PAYMENT_MONTHS, CARTE_GRISE_STATUS } from "@shared/schema";
import { useCreateSale } from "@/hooks/use-sales";
import { useQuery } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { AlertTriangle, Loader2, Plus, Zap } from "lucide-react";
import { z } from "zod";
import { useClients } from "@/hooks/use-clients";
import { useLocation } from "wouter";
import { apiRequest } from "@/lib/queryClient";

// Phase 8 brief: total_to_pay is server-managed (= invoice.total). The form
// no longer accepts a manual price; we still send 0 so the backend default
// applies, and the invoice sync hook will overwrite it once the BL is created.
const formSchema = insertSaleSchema.extend({
  advance: z.coerce.number(),
  paymentMonths: z.coerce.number().min(0).max(24).default(0),
  startMonth: z.string().optional(),
  divisionType: z.enum(["decimal", "rounded"]).default("rounded"),
});

type LivraisonSummary = {
  id: number;
  bonNumber: string;
  date: string;
  clientName: string;
  factureNumber: string;
  status: string;
};

type LivraisonDetail = LivraisonSummary & {
  idClient: string;
  lines: {
    id: number;
    designation: string;
    serialNumber: string;
    montantTtc: number;
    ref: string;
  }[];
};

export function CreateSaleDialog() {
  const [open, setOpen] = useState(false);
  const { toast } = useToast();
  const createSale = useCreateSale();
  const { data: clients = [] } = useClients();
  const [clientSelectValue, setClientSelectValue] = useState<string>("");
  const [, setLocation] = useLocation();
  const [autofillLoading, setAutofillLoading] = useState(false);

  const { data: livraisons = [] } = useQuery<LivraisonSummary[]>({
    queryKey: ["/api/livraisons"],
    select: (data: any[]) =>
      data
        .filter((l) => l.status === "validated" && l.factureNumber)
        .sort((a, b) => b.bonNumber.localeCompare(a.bonNumber)),
  });

  const form = useForm<z.infer<typeof formSchema>>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      invoiceNumber: "",
      date: new Date().toISOString().split("T")[0],
      designation: "",
      clientType: "B2C",
      clientName: "",
      chassisNumber: "",
      registrationNumber: "",
      grayCardStatus: "A Déposer",
      conventionName: "",
      totalToPay: 0,
      advance: 0,
      payments: {},
      paymentMonths: 0,
      startMonth: PAYMENT_MONTHS[0],
      paymentDay: 1,
      divisionType: "rounded",
    },
  });

  const advance = form.watch("advance");
  const paymentMonths = form.watch("paymentMonths");
  const startMonth = form.watch("startMonth");
  const divisionType = form.watch("divisionType");
  const clientType = form.watch("clientType");
  // Phase 9 brief: chassis presence decides moto vs accessory.
  // Accessories (no chassis) keep manual pricing; motos defer to invoice.
  const chassisWatch = form.watch("chassisNumber");
  const isAccessory = !((chassisWatch ?? "").trim());

  const handleAutofill = async (livraisonId: string) => {
    if (!livraisonId) return;
    setAutofillLoading(true);
    try {
      const res = await apiRequest("GET", `/api/livraisons/${livraisonId}`);
      const liv: LivraisonDetail = await res.json();
      const firstLine = liv.lines?.[0];

      form.setValue("invoiceNumber", liv.factureNumber || "");
      form.setValue("date", liv.date || "");
      form.setValue("clientName", liv.clientName || "");
      if (firstLine) {
        form.setValue("designation", firstLine.designation || "");
        form.setValue("chassisNumber", firstLine.serialNumber || "");
        // Phase 8: do NOT pre-fill total_to_pay from the BL line — the backend
        // sync hook will set it from invoice.total once the BL is validated.
      }
      setClientSelectValue("");
      toast({ title: "Données importées", description: `BL ${liv.bonNumber} → Facture ${liv.factureNumber}` });
    } catch {
      toast({ title: "Erreur", description: "Impossible de charger le BL.", variant: "destructive" });
    } finally {
      setAutofillLoading(false);
    }
  };

  const onSubmit = async (values: z.infer<typeof formSchema>) => {
    try {
      const { paymentMonths, startMonth, divisionType, ...saleData } = values;
      const payments: Record<string, { amount: number; isPaid: boolean }> = {};

      // Phase 8 brief: at sale creation we don't know the price yet (it comes
      // from the invoice). Pre-create empty installment buckets so the user can
      // pick a schedule; the credit amount will resolve once the BL is created.
      if (paymentMonths > 0 && startMonth) {
        const startIndex = PAYMENT_MONTHS.indexOf(startMonth as any);
        for (let i = 0; i < paymentMonths; i++) {
          const monthIndex = startIndex + i;
          if (monthIndex < PAYMENT_MONTHS.length) {
            payments[PAYMENT_MONTHS[monthIndex]] = { amount: 0, isPaid: false };
          }
        }
      }
      // divisionType is currently unused (no manual price); kept for future use
      void divisionType;

      await createSale.mutateAsync({ ...saleData, payments });
      toast({ title: "Succès", description: "La vente a été enregistrée avec succès." });
      setOpen(false);
      form.reset();
    } catch (error: any) {
      toast({ title: "Erreur", description: error.message, variant: "destructive" });
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button className="gap-1.5 shadow-lg shadow-primary/20 hover:shadow-primary/30 transition-all px-2.5 md:px-4" title="Nouvelle Vente">
          <Plus className="w-4 h-4 shrink-0" />
          <span className="hidden md:inline">Nouvelle Vente</span>
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto custom-scrollbar">
        <DialogHeader>
          <DialogTitle className="text-2xl font-bold font-display">Nouvelle Vente</DialogTitle>
        </DialogHeader>

        {/* ─── Auto-fill from validated BL ─── */}
        {livraisons.length > 0 && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 p-3 flex items-center gap-3">
            <Zap className="w-4 h-4 text-emerald-600 shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-xs font-semibold text-emerald-800 mb-1">Remplir depuis un BL validé</p>
              <Select onValueChange={handleAutofill} disabled={autofillLoading}>
                <SelectTrigger className="h-8 text-xs bg-white border-emerald-200" data-testid="select-autofill-bl">
                  <SelectValue placeholder="Sélectionner un bon de livraison validé..." />
                </SelectTrigger>
                <SelectContent>
                  {livraisons.map((l) => (
                    <SelectItem key={l.id} value={l.id.toString()}>
                      <span className="font-mono font-bold text-indigo-700">{l.bonNumber}</span>
                      <span className="mx-1.5 text-muted-foreground">·</span>
                      <span>{l.clientName}</span>
                      <span className="mx-1.5 text-muted-foreground">·</span>
                      <span className="text-emerald-700">F/{l.factureNumber}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {autofillLoading && <Loader2 className="w-4 h-4 animate-spin text-emerald-600" />}
          </div>
        )}

        <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6 pt-2">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label>N° Facture</Label>
              <Input {...form.register("invoiceNumber")} placeholder="Ex: F2025-001" data-testid="input-invoice-number" />
            </div>

            <div className="space-y-2">
              <Label>Date</Label>
              <Input
                type="date"
                {...form.register("date")}
                className="block w-full"
                data-testid="input-sale-date"
              />
            </div>

            <div className="space-y-2 md:col-span-2">
              <Label>Désignation</Label>
              <Input {...form.register("designation")} data-testid="input-designation" />
            </div>

            <div className="space-y-2">
              <Label>Type Client</Label>
              <Select
                onValueChange={(val) => {
                  form.setValue("clientType", val);
                  if (val !== "Convention") form.setValue("conventionName", "");
                }}
                defaultValue="B2C"
              >
                <SelectTrigger data-testid="select-client-type">
                  <SelectValue placeholder="Choisir..." />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="B2C">B2C (Particulier)</SelectItem>
                  <SelectItem value="B2B">B2B (Professionnel)</SelectItem>
                  <SelectItem value="Convention">Convention</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label>Nom / Prénom (client)</Label>
              <div className="flex gap-2">
                <div className="flex-1">
                  <Select
                    value={clientSelectValue}
                    onValueChange={(val) => {
                      setClientSelectValue(val);
                      const client = clients.find((c) => c.id.toString() === val);
                      form.setValue("clientName", client ? client.nomPrenom : "");
                    }}
                  >
                    <SelectTrigger data-testid="select-client">
                      <SelectValue placeholder="Choisir un client existant" />
                    </SelectTrigger>
                    <SelectContent>
                      {clients.map((c) => (
                        <SelectItem key={c.id} value={c.id.toString()}>
                          {c.nomPrenom}
                          {c.numeroTelephone ? ` (${c.numeroTelephone})` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="shrink-0"
                  onClick={() => { setOpen(false); setLocation("/gestion/clients"); }}
                  data-testid="btn-go-clients"
                >
                  <Plus className="w-4 h-4" />
                </Button>
              </div>
              <Input
                className="mt-2"
                placeholder="Ou saisir un nouveau client"
                {...form.register("clientName")}
                onChange={(e) => { form.setValue("clientName", e.target.value); setClientSelectValue(""); }}
                data-testid="input-client-name"
              />
            </div>

            {clientType === "Convention" && (
              <div className="space-y-2">
                <Label>Nom de la Convention</Label>
                <Input {...form.register("conventionName")} placeholder="Ex: convention steg" data-testid="input-convention-name" />
              </div>
            )}

            <div className="space-y-2">
              <Label>N° Châssis</Label>
              <Input {...form.register("chassisNumber")} data-testid="input-chassis-number" />
            </div>

            <div className="space-y-2">
              <Label>Immatriculation</Label>
              <Input {...form.register("registrationNumber")} data-testid="input-registration-number" />
            </div>

            <div className="space-y-2">
              <Label>Carte Grise</Label>
              <Select onValueChange={(val) => form.setValue("grayCardStatus", val)} defaultValue="A Déposer">
                <SelectTrigger data-testid="select-gray-card">
                  <SelectValue placeholder="Statut..." />
                </SelectTrigger>
                <SelectContent>
                  {CARTE_GRISE_STATUS.map((status) => (
                    <SelectItem key={status} value={status}>{status}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Phase 9 brief: pricing depends on product type (chassis presence). */}
            {isAccessory ? (
              <>
                <div className="md:col-span-2 rounded-md border border-emerald-200 bg-emerald-50/60 dark:bg-emerald-950/30 dark:border-emerald-900 px-3 py-2.5 flex items-start gap-2" data-testid="notice-accessory-mode">
                  <AlertTriangle className="w-4 h-4 text-emerald-600 mt-0.5 shrink-0" />
                  <div className="text-[12px] text-emerald-900 dark:text-emerald-200 leading-snug">
                    <div className="font-semibold">Mode Accessoire (sans châssis).</div>
                    <div className="text-[11px] text-emerald-700/90 dark:text-emerald-300/90">
                      Saisissez le prix de vente ci-dessous. Aucun bon de livraison ni facture n'est requis.
                    </div>
                  </div>
                </div>
                <div className="space-y-2">
                  <Label>Prix total (TND)</Label>
                  <Input
                    type="number"
                    step="0.01"
                    min={0}
                    inputMode="decimal"
                    {...form.register("totalToPay", { valueAsNumber: true })}
                    data-testid="input-total-to-pay-accessory"
                  />
                </div>
              </>
            ) : (
              <div className="md:col-span-2 rounded-md border border-blue-200 bg-blue-50/60 dark:bg-blue-950/30 dark:border-blue-900 px-3 py-2.5 flex items-start gap-2" data-testid="notice-price-from-invoice">
                <AlertTriangle className="w-4 h-4 text-blue-600 mt-0.5 shrink-0" />
                <div className="text-[12px] text-blue-900 dark:text-blue-200 leading-snug">
                  <div className="font-semibold">Mode Moto — prix défini par la facture.</div>
                  <div className="text-[11px] text-blue-700/90 dark:text-blue-300/90">
                    Tant que le bon de livraison client n'est pas créé, la vente reste en attente de facture.
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-2">
              <Label>Avance (TND)</Label>
              <Input type="number" step="0.01" min={0} inputMode="decimal" {...form.register("advance")} data-testid="input-advance" />
            </div>

            <div className="space-y-2">
              <Label className="text-muted-foreground">Crédit (Reste)</Label>
              <Input value="—" disabled className="bg-muted text-muted-foreground" data-testid="text-credit-pending" />
            </div>

            <div className="space-y-2">
              <Label>Nombre de mensualités</Label>
              <Select onValueChange={(val) => form.setValue("paymentMonths", parseInt(val))} defaultValue="0">
                <SelectTrigger data-testid="select-payment-months">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 18, 24].map((n) => (
                    <SelectItem key={n} value={n.toString()}>{n === 0 ? "Aucun" : `${n} mois`}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {paymentMonths > 0 && (
              <>
                <div className="space-y-2">
                  <Label>Type de division</Label>
                  <Select onValueChange={(val) => form.setValue("divisionType", val as "decimal" | "rounded")} defaultValue="rounded">
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="rounded">Arrondi (nombres entiers)</SelectItem>
                      <SelectItem value="decimal">Décimal (montants exacts)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label>Mois de début</Label>
                  <Input
                    type="month"
                    onChange={(e) => {
                      const [year, month] = e.target.value.split("-");
                      const monthNames = ["janvier", "fevrier", "mars", "avril", "mai", "juin", "juillet", "aout", "septembre", "octobre", "novembre", "decembre"];
                      const monthKey = `${monthNames[parseInt(month) - 1]}_${year}`;
                      form.setValue("startMonth", monthKey);
                    }}
                    defaultValue={`${PAYMENT_MONTHS[0].split("_")[1]}-${String(1 + ["janvier", "fevrier", "mars", "avril", "mai", "juin", "juillet", "aout", "septembre", "octobre", "novembre", "decembre"].indexOf(PAYMENT_MONTHS[0].split("_")[0].toLowerCase())).padStart(2, "0")}`}
                  />
                </div>
                <div className="space-y-2">
                  <Label>Jour de début</Label>
                  <Select onValueChange={(val) => form.setValue("paymentDay", parseInt(val))} defaultValue={form.getValues("paymentDay")?.toString() || "1"}>
                    <SelectTrigger>
                      <SelectValue placeholder="Jour..." />
                    </SelectTrigger>
                    <SelectContent>
                      {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                        <SelectItem key={d} value={d.toString()}>{d}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </>
            )}
          </div>

          <div className="flex justify-end gap-3 pt-4 border-t">
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Annuler</Button>
            <Button type="submit" disabled={createSale.isPending} data-testid="btn-submit-sale">
              {createSale.isPending ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Enregistrement...</> : "Enregistrer"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
