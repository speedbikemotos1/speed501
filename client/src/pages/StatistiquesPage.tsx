import { useMemo, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import Dashboard from "@/pages/Dashboard";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid,
  PieChart, Pie, Cell, Legend, LineChart, Line,
} from "recharts";
import {
  TrendingUp, DollarSign, Bike, Clock, AlertTriangle, Download,
  Wallet, PieChart as PieIcon, Filter, RefreshCw, Award, Target,
  Boxes, ChevronRight, Zap,
} from "lucide-react";

type Severity = "none" | "low" | "med" | "high";

type Stats = {
  filters: any;
  kpis: {
    totalMotosTracked: number;
    totalSold: number;
    totalRevenue: number;
    totalCost: number;
    totalProfit: number;
    avgProfit: number;
    totalCollected: number;
    totalOutstanding: number;
    cashVsCreditRatio: number;
    avgDepositPct: number;
    avgTimeToSell: number;
    medianTimeToSell: number;
    fastestSale: number;
    slowestSale: number;
    growthRate: number | null;
  };
  stock: {
    total: number; available: number; sold: number; returned: number;
    turnover: number; deadStockCount: number;
    deadStock: { chassis: string; designation: string; model: string; color: string; purchasePrice: number; receptionDate: string; daysInStock: number }[];
  };
  profitability: {
    byModel: { model: string; count: number; revenue: number; profit: number; avgProfit: number; avgTimeToSell: number | null }[];
    mostProfitable: { model: string; profit: number; count: number } | null;
    leastProfitable: { model: string; profit: number; count: number } | null;
  };
  colors: {
    all: { color: string; count: number; profit: number; avgTimeToSell: number | null }[];
    fastest: { color: string; count: number; profit: number; avgTimeToSell: number | null }[];
  };
  payments: {
    distribution: { name: string; value: number; pct: number }[];
    topOutstandingClients: { client: string; outstanding: number }[];
  };
  trends: { month: string; revenue: number; profit: number; count: number }[];
  alerts: { level: "warning" | "danger"; type: string; title: string; detail: string }[];
  priceSources: {
    fromInvoice: number;
    fromSales: number;
    missing: number;
    mismatchCount: number;
    mismatchTotalDiff: number;
  };
  priceInconsistencies: {
    chassis: string; designation: string; model: string; color: string;
    invoiceTotal: number | null; salesTotal: number | null; diff: number;
    invoiceRef: string | null; client: string; saleDate: string | null;
    usedPrice: number; usedSource: "invoice" | "sales" | "none";
    saleId: number | null; severity: Severity; correctedFromInvoice: boolean;
  }[];
  details: {
    chassis: string; designation: string; model: string; color: string;
    purchasePrice: number; sellPrice: number; profit: number;
    priceSource: "invoice" | "sales" | "none";
    invoiceTotal: number | null; salesTotal: number | null;
    invoiceRef: string | null;
    priceMismatch: boolean; priceDiff: number;
    receptionDate: string | null; saleDate: string | null;
    timeToSellDays: number | null; client: string; clientType: string;
    paid: number; remaining: number; paymentStatus: string;
    saleId: number | null; severity: Severity; correctedFromInvoice: boolean;
  }[];
};

const fmtMoney = (n: number) =>
  `${Math.round(n).toLocaleString("fr-FR")} TND`;

const PIE_COLORS = ["#22c55e", "#ef4444", "#f59e0b"];
const BAR_COLORS = ["#3b82f6", "#6366f1", "#8b5cf6", "#a855f7", "#ec4899", "#f43f5e", "#f97316", "#eab308", "#84cc16", "#10b981", "#06b6d4", "#0ea5e9"];

export default function StatistiquesPage() {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [model, setModel] = useState("");
  const [color, setColor] = useState("");
  const [deadDays, setDeadDays] = useState(30);
  const [lowProfit, setLowProfit] = useState(200);

  // Pending filter values (not yet applied)
  const [pendingFrom, setPendingFrom] = useState("");
  const [pendingTo, setPendingTo] = useState("");
  const [pendingModel, setPendingModel] = useState("");
  const [pendingColor, setPendingColor] = useState("");
  const [pendingDeadDays, setPendingDeadDays] = useState(30);
  const [pendingLowProfit, setPendingLowProfit] = useState(200);

  const [drillModel, setDrillModel] = useState<string | null>(null);

  const queryKey = useMemo(() => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (model) params.set("model", model);
    if (color) params.set("color", color);
    params.set("deadDays", String(deadDays));
    params.set("lowProfit", String(lowProfit));
    const qs = params.toString();
    return ["/api/statistiques", qs ? `?${qs}` : ""];
  }, [from, to, model, color, deadDays, lowProfit]);

  const { data, isLoading, refetch, isFetching } = useQuery<Stats>({ queryKey });

  const applyFilters = () => {
    setFrom(pendingFrom);
    setTo(pendingTo);
    setModel(pendingModel);
    setColor(pendingColor);
    setDeadDays(pendingDeadDays);
    setLowProfit(pendingLowProfit);
  };

  const resetFilters = () => {
    setPendingFrom(""); setPendingTo(""); setPendingModel(""); setPendingColor("");
    setPendingDeadDays(30); setPendingLowProfit(200);
    setFrom(""); setTo(""); setModel(""); setColor("");
    setDeadDays(30); setLowProfit(200);
    setDrillModel(null);
  };

  const exportCSV = () => {
    if (!data) return;
    const rows = [
      ["Chassis", "Désignation", "Modèle", "Couleur", "Prix achat", "Prix vente", "Source prix", "Réf facture/BL", "Total facture", "Total vente", "Écart", "Profit", "Date achat", "Date vente", "Délai (j)", "Client", "Type client", "Payé", "Reste", "Statut"],
      ...data.details.map(d => [
        d.chassis, d.designation, d.model, d.color,
        String(d.purchasePrice), String(d.sellPrice),
        d.priceSource === "invoice" ? "Facture" : d.priceSource === "sales" ? "Vente (fallback)" : "Aucune",
        d.invoiceRef ?? "",
        d.invoiceTotal != null ? String(d.invoiceTotal) : "",
        d.salesTotal != null ? String(d.salesTotal) : "",
        d.priceMismatch ? String(d.priceDiff) : "",
        String(d.profit),
        d.receptionDate ?? "", d.saleDate ?? "",
        d.timeToSellDays != null ? String(d.timeToSellDays) : "",
        d.client, d.clientType, String(d.paid), String(d.remaining), d.paymentStatus,
      ]),
    ];
    const csv = rows.map(r => r.map(c => `"${(c ?? "").toString().replace(/"/g, '""')}"`).join(",")).join("\n");
    const blob = new Blob([`\ufeff${csv}`], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `statistiques_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const drillRows = useMemo(() => {
    if (!data || !drillModel) return data?.details ?? [];
    return data.details.filter(d => d.model === drillModel);
  }, [data, drillModel]);

  // PHASE 6 — actions on each price-mismatch row
  const { toast } = useToast();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["/api/statistiques"] });

  const correctMutation = useMutation({
    mutationFn: async (saleId: number) => {
      const res = await apiRequest("POST", `/api/sales/${saleId}/correct-from-invoice`);
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Vente corrigée", description: "Le prix a été aligné sur la facture." });
      invalidate();
      queryClient.invalidateQueries({ queryKey: ["/api/sales"] });
    },
    onError: (e: any) => toast({ title: "Échec", description: e.message ?? "Correction impossible.", variant: "destructive" }),
  });

  const reviewedMutation = useMutation({
    mutationFn: async (saleId: number) => {
      const res = await apiRequest("POST", `/api/sales/${saleId}/mark-reviewed`);
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Marqué comme vérifié", description: "L'écart est conservé et acquitté." });
      invalidate();
      queryClient.invalidateQueries({ queryKey: ["/api/sales"] });
    },
    onError: (e: any) => toast({ title: "Échec", description: e.message ?? "Action impossible.", variant: "destructive" }),
  });

  if (isLoading || !data) {
    return (
      <Dashboard contentOnly>
        <div className="flex items-center justify-center h-96 text-muted-foreground" data-testid="text-loading-stats">
          <RefreshCw className="w-5 h-5 animate-spin mr-2" /> Chargement des statistiques…
        </div>
      </Dashboard>
    );
  }

  const k = data.kpis;

  return (
    <Dashboard contentOnly>
      <div className="space-y-4 print:space-y-2">
        {/* Header */}
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div>
            <h1 className="text-2xl font-black tracking-tight" data-testid="text-stats-title">
              Statistiques avancées
            </h1>
            <p className="text-xs text-muted-foreground">
              Analyses business pour optimiser ventes, marges et trésorerie
            </p>
          </div>
          <div className="flex items-center gap-2 print:hidden">
            <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching} data-testid="button-refresh-stats">
              <RefreshCw className={`w-4 h-4 mr-1 ${isFetching ? "animate-spin" : ""}`} /> Rafraîchir
            </Button>
            <Button variant="outline" size="sm" onClick={exportCSV} data-testid="button-export-csv">
              <Download className="w-4 h-4 mr-1" /> Export CSV
            </Button>
            <Button variant="outline" size="sm" onClick={() => window.print()} data-testid="button-print">
              Imprimer
            </Button>
          </div>
        </div>

        {/* Filters */}
        <Card className="print:hidden">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm flex items-center gap-2">
              <Filter className="w-4 h-4" /> Filtres
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-7 gap-3">
              <div>
                <Label className="text-xs">Du</Label>
                <Input type="date" value={pendingFrom} onChange={e => setPendingFrom(e.target.value)} data-testid="input-filter-from" />
              </div>
              <div>
                <Label className="text-xs">Au</Label>
                <Input type="date" value={pendingTo} onChange={e => setPendingTo(e.target.value)} data-testid="input-filter-to" />
              </div>
              <div>
                <Label className="text-xs">Modèle</Label>
                <Input placeholder="ex: PISTA" value={pendingModel} onChange={e => setPendingModel(e.target.value)} data-testid="input-filter-model" />
              </div>
              <div>
                <Label className="text-xs">Couleur</Label>
                <Input placeholder="ex: NOIRE" value={pendingColor} onChange={e => setPendingColor(e.target.value)} data-testid="input-filter-color" />
              </div>
              <div>
                <Label className="text-xs">Stock dormant (j)</Label>
                <Input type="number" min={1} value={pendingDeadDays} onChange={e => setPendingDeadDays(Number(e.target.value) || 30)} data-testid="input-filter-dead-days" />
              </div>
              <div>
                <Label className="text-xs">Marge faible (TND)</Label>
                <Input type="number" min={0} value={pendingLowProfit} onChange={e => setPendingLowProfit(Number(e.target.value) || 0)} data-testid="input-filter-low-profit" />
              </div>
              <div className="flex items-end gap-2">
                <Button onClick={applyFilters} className="flex-1" data-testid="button-apply-filters">Appliquer</Button>
                <Button onClick={resetFilters} variant="ghost" data-testid="button-reset-filters">Reset</Button>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Alerts */}
        {data.alerts.length > 0 && (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
            {data.alerts.map((a, i) => (
              <Card key={i} className={`border-l-4 ${a.level === "danger" ? "border-l-red-500 bg-red-50/50" : "border-l-orange-500 bg-orange-50/50"}`} data-testid={`alert-${a.type}`}>
                <CardContent className="pt-4 pb-3">
                  <div className="flex gap-2 items-start">
                    <AlertTriangle className={`w-4 h-4 mt-0.5 ${a.level === "danger" ? "text-red-600" : "text-orange-600"}`} />
                    <div className="min-w-0">
                      <div className="font-bold text-sm leading-tight">{a.title}</div>
                      <div className="text-xs text-muted-foreground mt-0.5">{a.detail}</div>
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {/* KPI Cards */}
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          <KpiCard icon={<Bike className="w-4 h-4" />} label="Motos vendues" value={String(k.totalSold)} sub={`${k.totalMotosTracked} suivies`} color="blue" testId="kpi-sold" />
          <KpiCard icon={<DollarSign className="w-4 h-4" />} label="Chiffre d'affaires" value={fmtMoney(k.totalRevenue)} sub={`Coût: ${fmtMoney(k.totalCost)}`} color="emerald" testId="kpi-revenue" />
          <KpiCard icon={<TrendingUp className="w-4 h-4" />} label="Profit total" value={fmtMoney(k.totalProfit)} sub={`Moy: ${fmtMoney(k.avgProfit)}/moto`} color="green" testId="kpi-profit" />
          <KpiCard icon={<Wallet className="w-4 h-4" />} label="Encaissé" value={fmtMoney(k.totalCollected)} sub={`Impayé: ${fmtMoney(k.totalOutstanding)}`} color="indigo" testId="kpi-collected" />
          <KpiCard icon={<Clock className="w-4 h-4" />} label="Délai moy. vente" value={`${Math.round(k.avgTimeToSell)} j`} sub={`Méd: ${Math.round(k.medianTimeToSell)} j`} color="violet" testId="kpi-tts" />
          <KpiCard icon={<Zap className="w-4 h-4" />} label="Cash / CA" value={`${Math.round(k.cashVsCreditRatio * 100)}%`} sub={`Acompte moy: ${Math.round(k.avgDepositPct)}%`} color="rose" testId="kpi-cashratio" />
        </div>

        {/* Highlights row */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <Card data-testid="card-most-profitable">
            <CardContent className="pt-4">
              <div className="text-xs text-muted-foreground flex items-center gap-1"><Award className="w-3 h-3" /> Modèle le plus rentable</div>
              <div className="font-bold mt-1 truncate">{data.profitability.mostProfitable?.model ?? "—"}</div>
              <div className="text-emerald-600 font-bold text-lg">
                {data.profitability.mostProfitable ? fmtMoney(data.profitability.mostProfitable.profit) : "—"}
              </div>
            </CardContent>
          </Card>
          <Card data-testid="card-fastest-sale">
            <CardContent className="pt-4">
              <div className="text-xs text-muted-foreground flex items-center gap-1"><Zap className="w-3 h-3" /> Vente la plus rapide</div>
              <div className="font-bold mt-1">{k.fastestSale} jours</div>
              <div className="text-xs text-muted-foreground">Plus longue: {k.slowestSale} j</div>
            </CardContent>
          </Card>
          <Card data-testid="card-growth">
            <CardContent className="pt-4">
              <div className="text-xs text-muted-foreground flex items-center gap-1"><TrendingUp className="w-3 h-3" /> Croissance (m/m)</div>
              <div className={`font-bold mt-1 text-lg ${k.growthRate == null ? "" : k.growthRate >= 0 ? "text-emerald-600" : "text-red-600"}`}>
                {k.growthRate == null ? "—" : `${k.growthRate >= 0 ? "+" : ""}${k.growthRate.toFixed(1)}%`}
              </div>
              <div className="text-xs text-muted-foreground">Sur le dernier mois</div>
            </CardContent>
          </Card>
        </div>

        {/* Charts */}
        <Tabs defaultValue="models" className="w-full">
          <TabsList>
            <TabsTrigger value="models" data-testid="tab-models">Modèles</TabsTrigger>
            <TabsTrigger value="colors" data-testid="tab-colors">Couleurs</TabsTrigger>
            <TabsTrigger value="payments" data-testid="tab-payments">Paiements</TabsTrigger>
            <TabsTrigger value="trends" data-testid="tab-trends">Tendances</TabsTrigger>
            <TabsTrigger value="stock" data-testid="tab-stock">Stock</TabsTrigger>
            <TabsTrigger value="prices" data-testid="tab-prices" className="relative">
              Cohérence prix
              {data.priceSources.mismatchCount > 0 && (
                <Badge variant="destructive" className="ml-1.5 h-4 min-w-4 px-1 text-[10px]">
                  {data.priceSources.mismatchCount}
                </Badge>
              )}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="models" className="space-y-3">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">Top modèles vendus (cliquer pour détail)</CardTitle>
              </CardHeader>
              <CardContent style={{ height: 320 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={data.profitability.byModel.slice(0, 12)}
                    onClick={(state: any) => {
                      const lbl = state?.activeLabel;
                      if (lbl) setDrillModel(lbl);
                    }}
                  >
                    <CartesianGrid strokeDasharray="3 3" />
                    <XAxis dataKey="model" tick={{ fontSize: 10 }} interval={0} angle={-25} textAnchor="end" height={70} />
                    <YAxis tick={{ fontSize: 11 }} />
                    <Tooltip formatter={(v: any, name: any) => name === "profit" || name === "revenue" ? fmtMoney(Number(v)) : v} />
                    <Legend />
                    <Bar dataKey="count" name="Quantité" fill="#3b82f6" cursor="pointer" />
                    <Bar dataKey="profit" name="Profit (TND)" fill="#10b981" cursor="pointer" />
                  </BarChart>
                </ResponsiveContainer>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm flex items-center justify-between">
                  Profitabilité par modèle
                  {drillModel && (
                    <Button size="sm" variant="ghost" onClick={() => setDrillModel(null)} data-testid="button-clear-drill">
                      Effacer filtre: {drillModel}
                    </Button>
                  )}
                </CardTitle>
              </CardHeader>
              <CardContent className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Modèle</TableHead>
                      <TableHead className="text-right">Vendus</TableHead>
                      <TableHead className="text-right">CA</TableHead>
                      <TableHead className="text-right">Profit</TableHead>
                      <TableHead className="text-right">Profit / moto</TableHead>
                      <TableHead className="text-right">Délai moy.</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.profitability.byModel.map(b => (
                      <TableRow key={b.model} className="cursor-pointer hover:bg-muted/40" onClick={() => setDrillModel(b.model)} data-testid={`row-model-${b.model}`}>
                        <TableCell className="font-medium">
                          <div className="flex items-center gap-1">
                            {b.model} <ChevronRight className="w-3 h-3 opacity-50" />
                          </div>
                        </TableCell>
                        <TableCell className="text-right">{b.count}</TableCell>
                        <TableCell className="text-right">{fmtMoney(b.revenue)}</TableCell>
                        <TableCell className={`text-right font-semibold ${b.profit < 0 ? "text-red-600" : "text-emerald-600"}`}>{fmtMoney(b.profit)}</TableCell>
                        <TableCell className="text-right">{fmtMoney(b.avgProfit)}</TableCell>
                        <TableCell className="text-right">{b.avgTimeToSell != null ? `${Math.round(b.avgTimeToSell)} j` : "—"}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="colors" className="space-y-3">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm">Couleurs les plus vendues</CardTitle>
                </CardHeader>
                <CardContent style={{ height: 280 }}>
                  <ResponsiveContainer>
                    <BarChart data={data.colors.all.slice(0, 10)}>
                      <CartesianGrid strokeDasharray="3 3" />
                      <XAxis dataKey="color" tick={{ fontSize: 10 }} interval={0} angle={-25} textAnchor="end" height={60} />
                      <YAxis tick={{ fontSize: 11 }} />
                      <Tooltip />
                      <Bar dataKey="count" name="Quantité">
                        {data.colors.all.slice(0, 10).map((_, i) => (
                          <Cell key={i} fill={BAR_COLORS[i % BAR_COLORS.length]} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm flex items-center gap-1"><Zap className="w-3 h-3" /> Couleurs les plus rapides à vendre</CardTitle>
                </CardHeader>
                <CardContent>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Couleur</TableHead>
                        <TableHead className="text-right">Vendus</TableHead>
                        <TableHead className="text-right">Délai moyen</TableHead>
                        <TableHead className="text-right">Profit</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.colors.fastest.map(c => (
                        <TableRow key={c.color}>
                          <TableCell className="font-medium">{c.color}</TableCell>
                          <TableCell className="text-right">{c.count}</TableCell>
                          <TableCell className="text-right text-emerald-700 font-semibold">{Math.round(c.avgTimeToSell ?? 0)} j</TableCell>
                          <TableCell className="text-right">{fmtMoney(c.profit)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </div>
          </TabsContent>

          <TabsContent value="payments" className="space-y-3">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm flex items-center gap-1"><PieIcon className="w-3 h-3" /> Distribution des paiements</CardTitle>
                </CardHeader>
                <CardContent style={{ height: 280 }}>
                  <ResponsiveContainer>
                    <PieChart>
                      <Pie
                        data={data.payments.distribution}
                        dataKey="value"
                        nameKey="name"
                        cx="50%"
                        cy="50%"
                        outerRadius={90}
                        label={(d: any) => `${d.name}: ${Math.round(d.pct)}%`}
                      >
                        {data.payments.distribution.map((_, i) => (
                          <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />
                        ))}
                      </Pie>
                      <Tooltip />
                      <Legend />
                    </PieChart>
                  </ResponsiveContainer>
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm flex items-center gap-1"><AlertTriangle className="w-3 h-3 text-orange-500" /> Clients à fort impayé</CardTitle>
                </CardHeader>
                <CardContent>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Client</TableHead>
                        <TableHead className="text-right">Reste à payer</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.payments.topOutstandingClients.length === 0 ? (
                        <TableRow><TableCell colSpan={2} className="text-center text-muted-foreground">Aucun impayé</TableCell></TableRow>
                      ) : data.payments.topOutstandingClients.map(c => (
                        <TableRow key={c.client}>
                          <TableCell className="font-medium truncate max-w-[260px]" title={c.client}>{c.client}</TableCell>
                          <TableCell className="text-right text-red-600 font-bold">{fmtMoney(c.outstanding)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            </div>
          </TabsContent>

          <TabsContent value="trends" className="space-y-3">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">Évolution mensuelle</CardTitle>
              </CardHeader>
              <CardContent style={{ height: 320 }}>
                <ResponsiveContainer>
                  <LineChart data={data.trends}>
                    <CartesianGrid strokeDasharray="3 3" />
                    <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 11 }} />
                    <Tooltip formatter={(v: any, name: any) => name === "count" ? v : fmtMoney(Number(v))} />
                    <Legend />
                    <Line type="monotone" dataKey="revenue" name="CA" stroke="#3b82f6" strokeWidth={2} />
                    <Line type="monotone" dataKey="profit" name="Profit" stroke="#10b981" strokeWidth={2} />
                    <Line type="monotone" dataKey="count" name="Ventes" stroke="#f59e0b" strokeWidth={2} />
                  </LineChart>
                </ResponsiveContainer>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="stock" className="space-y-3">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <KpiCard icon={<Boxes className="w-4 h-4" />} label="Disponibles" value={String(data.stock.available)} sub="En stock" color="blue" testId="stock-available" />
              <KpiCard icon={<Boxes className="w-4 h-4" />} label="Vendus" value={String(data.stock.sold)} sub="Livrés" color="green" testId="stock-sold" />
              <KpiCard icon={<Boxes className="w-4 h-4" />} label="Retournés" value={String(data.stock.returned)} sub="Retours" color="rose" testId="stock-returned" />
              <KpiCard icon={<Target className="w-4 h-4" />} label="Rotation" value={`${Math.round(data.stock.turnover * 100)}%`} sub={`${data.stock.deadStockCount} en stock dormant`} color="indigo" testId="stock-turnover" />
            </div>
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm flex items-center gap-1">
                  <AlertTriangle className="w-3 h-3 text-orange-500" />
                  Stock dormant (&gt; {deadDays} jours sans vente)
                </CardTitle>
              </CardHeader>
              <CardContent className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Chassis</TableHead>
                      <TableHead>Modèle</TableHead>
                      <TableHead>Couleur</TableHead>
                      <TableHead className="text-right">Prix achat</TableHead>
                      <TableHead>Date achat</TableHead>
                      <TableHead className="text-right">Jours en stock</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.stock.deadStock.length === 0 ? (
                      <TableRow><TableCell colSpan={6} className="text-center text-muted-foreground">Aucun stock dormant</TableCell></TableRow>
                    ) : data.stock.deadStock.map(d => (
                      <TableRow key={d.chassis} data-testid={`row-deadstock-${d.chassis}`}>
                        <TableCell className="font-mono text-xs">{d.chassis}</TableCell>
                        <TableCell>{d.model}</TableCell>
                        <TableCell>{d.color}</TableCell>
                        <TableCell className="text-right">{fmtMoney(d.purchasePrice)}</TableCell>
                        <TableCell>{d.receptionDate}</TableCell>
                        <TableCell className="text-right">
                          <Badge variant={d.daysInStock > 90 ? "destructive" : "secondary"}>{d.daysInStock} j</Badge>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="prices" className="space-y-3">
            <Card className="border-l-4 border-l-blue-500">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">Règle de prix appliquée</CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground space-y-1">
                <div><strong className="text-foreground">1.</strong> Source primaire : total de la <strong className="text-foreground">facture / bon de livraison client</strong> (TTC).</div>
                <div><strong className="text-foreground">2.</strong> Fallback : <code className="bg-muted px-1 rounded">sales.total_to_pay</code> (tableau Ventes).</div>
                <div><strong className="text-foreground">3.</strong> En cas d'écart, la <strong className="text-foreground">facture (BL) prévaut toujours</strong> et l'incohérence est signalée ci-dessous.</div>
                <div className="text-red-600 mt-2"><strong>Interdit :</strong> utiliser des données de stock ou le prix d'achat comme prix de vente.</div>
              </CardContent>
            </Card>

            <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
              <KpiCard icon={<DollarSign className="w-4 h-4" />} label="Prix issu de la facture" value={String(data.priceSources.fromInvoice)} sub="Source de vérité" color="emerald" testId="kpi-price-invoice" />
              <KpiCard icon={<AlertTriangle className="w-4 h-4" />} label="Fallback ventes" value={String(data.priceSources.fromSales)} sub="Bon de livraison manquant" color="orange" testId="kpi-price-sales" />
              <KpiCard icon={<AlertTriangle className="w-4 h-4" />} label="Sans aucun prix" value={String(data.priceSources.missing)} sub="Données incomplètes" color="red" testId="kpi-price-missing" />
              <KpiCard icon={<AlertTriangle className="w-4 h-4" />} label="Incohérences détectées" value={String(data.priceSources.mismatchCount)} sub={`Écart cumulé ${fmtMoney(data.priceSources.mismatchTotalDiff)}`} color="red" testId="kpi-price-mismatch" />
            </div>

            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-red-600" />
                  Incohérences Facture vs Vente ({data.priceInconsistencies.length})
                </CardTitle>
              </CardHeader>
              <CardContent className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Sévérité</TableHead>
                      <TableHead>Date</TableHead>
                      <TableHead>Réf BL/Facture</TableHead>
                      <TableHead>Chassis</TableHead>
                      <TableHead>Désignation</TableHead>
                      <TableHead>Client</TableHead>
                      <TableHead className="text-right">Total Facture</TableHead>
                      <TableHead className="text-right">Total Vente</TableHead>
                      <TableHead className="text-right">Écart</TableHead>
                      <TableHead className="text-right">Prix retenu</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.priceInconsistencies.length === 0 ? (
                      <TableRow><TableCell colSpan={11} className="text-center text-muted-foreground py-6">Aucune incohérence — toutes les factures correspondent aux ventes</TableCell></TableRow>
                    ) : data.priceInconsistencies.map(p => (
                      <TableRow
                        key={p.chassis}
                        data-testid={`row-mismatch-${p.chassis}`}
                        className={severityRowClass(p.severity)}
                      >
                        <TableCell><SeverityBadge severity={p.severity} /></TableCell>
                        <TableCell className="text-xs">{p.saleDate ?? "—"}</TableCell>
                        <TableCell className="text-xs font-mono">{p.invoiceRef ?? "—"}</TableCell>
                        <TableCell className="font-mono text-[10px]">{p.chassis}</TableCell>
                        <TableCell className="text-xs max-w-[180px] truncate" title={p.designation}>{p.designation}</TableCell>
                        <TableCell className="text-xs max-w-[150px] truncate" title={p.client}>{p.client}</TableCell>
                        <TableCell className="text-right text-xs font-semibold text-emerald-700">{p.invoiceTotal != null ? fmtMoney(p.invoiceTotal) : "—"}</TableCell>
                        <TableCell className="text-right text-xs">{p.salesTotal != null ? fmtMoney(p.salesTotal) : "—"}</TableCell>
                        <TableCell className={`text-right text-xs font-bold ${severityTextClass(p.severity)}`}>
                          {p.diff > 0 ? "+" : ""}{fmtMoney(p.diff)}
                        </TableCell>
                        <TableCell className="text-right text-xs">
                          <div className="font-semibold">{fmtMoney(p.usedPrice)}</div>
                          <Badge variant="outline" className="text-[9px] mt-0.5">Facture</Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            {p.correctedFromInvoice && (
                              <Badge className="bg-emerald-100 text-emerald-700 border-emerald-200 text-[10px]">Vérifié</Badge>
                            )}
                            <Button
                              size="sm"
                              variant="default"
                              className="h-7 px-2 text-[11px]"
                              disabled={!p.saleId || correctMutation.isPending || p.invoiceTotal == null}
                              onClick={() => p.saleId && correctMutation.mutate(p.saleId)}
                              data-testid={`button-fix-${p.chassis}`}
                              title="Réécrit total_to_pay = total facture (corrected_from_invoice = true)"
                            >
                              Corriger via facture
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-[11px]"
                              disabled={!p.saleId || reviewedMutation.isPending}
                              onClick={() => p.saleId && reviewedMutation.mutate(p.saleId)}
                              data-testid={`button-mark-reviewed-${p.chassis}`}
                              title="Conserve le total existant et marque l'écart comme vérifié"
                            >
                              Marquer vérifié
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>

        {/* Detailed sales table */}
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm flex items-center justify-between">
              <span>
                Détail des ventes ({drillRows.length})
                {drillModel && <Badge variant="secondary" className="ml-2">Filtré: {drillModel}</Badge>}
              </span>
              {drillModel && (
                <Button size="sm" variant="ghost" onClick={() => setDrillModel(null)}>Effacer</Button>
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date vente</TableHead>
                  <TableHead>Désignation</TableHead>
                  <TableHead>Chassis</TableHead>
                  <TableHead>Client</TableHead>
                  <TableHead className="text-right">Prix achat</TableHead>
                  <TableHead className="text-right">Prix vente</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead className="text-right">Profit</TableHead>
                  <TableHead className="text-right">Délai</TableHead>
                  <TableHead className="text-right">Reste</TableHead>
                  <TableHead>Statut</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {drillRows.slice(0, 200).map(d => (
                  <TableRow
                    key={d.chassis}
                    data-testid={`row-detail-${d.chassis}`}
                    className={d.priceMismatch ? "bg-orange-50 dark:bg-orange-950/30" : ""}
                  >
                    <TableCell className="text-xs">{d.saleDate ?? "—"}</TableCell>
                    <TableCell className="text-xs max-w-[200px] truncate" title={d.designation}>{d.designation}</TableCell>
                    <TableCell className="font-mono text-[10px]">{d.chassis}</TableCell>
                    <TableCell className="text-xs max-w-[160px] truncate" title={d.client}>{d.client}</TableCell>
                    <TableCell className="text-right text-xs">{fmtMoney(d.purchasePrice)}</TableCell>
                    <TableCell
                      className="text-right text-xs"
                      title={d.priceMismatch ? `Facture ${d.invoiceTotal} ≠ Vente ${d.salesTotal} (écart ${d.priceDiff})` : undefined}
                    >
                      {fmtMoney(d.sellPrice)}
                    </TableCell>
                    <TableCell>
                      <PriceSourceBadge source={d.priceSource} mismatch={d.priceMismatch} invoiceRef={d.invoiceRef} />
                    </TableCell>
                    <TableCell className={`text-right text-xs font-semibold ${d.profit < 0 ? "text-red-600" : "text-emerald-600"}`}>{fmtMoney(d.profit)}</TableCell>
                    <TableCell className="text-right text-xs">{d.timeToSellDays != null ? `${d.timeToSellDays} j` : "—"}</TableCell>
                    <TableCell className="text-right text-xs">{d.remaining > 0 ? <span className="text-red-600 font-semibold">{fmtMoney(d.remaining)}</span> : "—"}</TableCell>
                    <TableCell>
                      <PaymentBadge status={d.paymentStatus} />
                    </TableCell>
                  </TableRow>
                ))}
                {drillRows.length > 200 && (
                  <TableRow><TableCell colSpan={11} className="text-center text-xs text-muted-foreground">+ {drillRows.length - 200} lignes supplémentaires (export CSV pour la totalité)</TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </Dashboard>
  );
}

function KpiCard({
  icon, label, value, sub, color, testId,
}: { icon: React.ReactNode; label: string; value: string; sub?: string; color: string; testId?: string }) {
  const colorMap: Record<string, string> = {
    blue: "bg-blue-50 border-blue-200 text-blue-700",
    green: "bg-emerald-50 border-emerald-200 text-emerald-700",
    emerald: "bg-emerald-50 border-emerald-200 text-emerald-700",
    indigo: "bg-indigo-50 border-indigo-200 text-indigo-700",
    violet: "bg-violet-50 border-violet-200 text-violet-700",
    rose: "bg-rose-50 border-rose-200 text-rose-700",
  };
  return (
    <Card className={`border ${colorMap[color] ?? ""}`} data-testid={testId}>
      <CardContent className="pt-4 pb-3">
        <div className="flex items-center justify-between">
          <div className="text-xs font-semibold opacity-80 flex items-center gap-1">{icon} {label}</div>
        </div>
        <div className="text-xl font-black mt-1 leading-tight">{value}</div>
        {sub && <div className="text-[11px] text-muted-foreground mt-0.5">{sub}</div>}
      </CardContent>
    </Card>
  );
}

function PaymentBadge({ status }: { status: string }) {
  if (status === "paid") return <Badge className="bg-emerald-100 text-emerald-700 border-emerald-200">Payé</Badge>;
  if (status === "credit") return <Badge className="bg-red-100 text-red-700 border-red-200">Crédit</Badge>;
  if (status === "partial") return <Badge className="bg-orange-100 text-orange-700 border-orange-200">Partiel</Badge>;
  return <Badge variant="outline">—</Badge>;
}

// PHASE 6 — severity helpers (LOW <50 TND, MED 50-500 TND, HIGH >500 TND)
function severityRowClass(s: Severity): string {
  switch (s) {
    case "high": return "bg-red-50 dark:bg-red-950/30 hover:bg-red-100/70 dark:hover:bg-red-900/40";
    case "med":  return "bg-orange-50 dark:bg-orange-950/30 hover:bg-orange-100/70 dark:hover:bg-orange-900/40";
    case "low":  return "bg-yellow-50 dark:bg-yellow-950/20 hover:bg-yellow-100/70 dark:hover:bg-yellow-900/30";
    default:     return "";
  }
}
function severityTextClass(s: Severity): string {
  switch (s) {
    case "high": return "text-red-600";
    case "med":  return "text-orange-600";
    case "low":  return "text-yellow-700";
    default:     return "";
  }
}
function SeverityBadge({ severity }: { severity: Severity }) {
  if (severity === "high") return <Badge className="bg-red-100 text-red-800 border-red-300 text-[10px]">HAUTE</Badge>;
  if (severity === "med")  return <Badge className="bg-orange-100 text-orange-800 border-orange-300 text-[10px]">MOYENNE</Badge>;
  if (severity === "low")  return <Badge className="bg-yellow-100 text-yellow-800 border-yellow-300 text-[10px]">FAIBLE</Badge>;
  return <Badge variant="outline" className="text-[10px]">—</Badge>;
}

function PriceSourceBadge({ source, mismatch, invoiceRef }: { source: "invoice" | "sales" | "none"; mismatch: boolean; invoiceRef: string | null }) {
  if (source === "invoice") {
    return (
      <div className="flex flex-col gap-0.5 items-start">
        <Badge
          className={mismatch
            ? "bg-orange-100 text-orange-800 border-orange-300 text-[10px]"
            : "bg-emerald-100 text-emerald-700 border-emerald-200 text-[10px]"}
          title={mismatch ? "Facture utilisée — diffère du tableau Ventes" : "Issu de la facture / BL client"}
        >
          {mismatch ? "Facture ⚠" : "Facture"}
        </Badge>
        {invoiceRef && <span className="text-[9px] text-muted-foreground font-mono">{invoiceRef}</span>}
      </div>
    );
  }
  if (source === "sales") {
    return (
      <Badge
        className="bg-amber-100 text-amber-800 border-amber-300 text-[10px]"
        title="Aucun bon de livraison — fallback sur le tableau Ventes"
      >
        Vente (fallback)
      </Badge>
    );
  }
  return <Badge variant="outline" className="text-[10px]">Aucun</Badge>;
}
