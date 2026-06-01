import { useState, useMemo, useEffect } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Users, UserPlus } from "lucide-react";
import { useClients, useCreateClient } from "@/hooks/use-clients";
import { useToast } from "@/hooks/use-toast";

const CATEGORIES = ["Micro Entreprise", "PME/PMI", "Grand Compte", "Groupe De Sociétés", "B2C", "Passager"];
const FAMILLES = ["Client B2C", "CLIENT B2B", "CONVENTION STEG", "CLIENT PASSAGER"];
const CIVILITES = ["S.A", "S.A.R.L", "S.U.A.R.L", "Pers-Phys", "Etranger", "Etat"];
const MODES_REGLEMENT = ["Virement", "Traite", "Espèce", "Chèque", "Chèque 90 jours", "Chèque 60 jours", "Chèque ATB", "AVOIR", "Retenue"];
const BANQUES = ["Banque Zitouna", "AMEN BANK", "Arab Banking Corporation", "Arab Tunisian Bank", "Attijari Bank", "Beit Ettamwil Saoudi Tounsi", "Best Bank", "Banque de Financement des PME", "Banque Franco-Tunisienne", "Banque de l'habitat", "Banque Internationale Arabe", "Banque nationale agricole", "Banque de Sud", "Banque de Tunisie", "Banque Tuniso-Emiratie", "Banque Tuniso-Kowétienne", "Banque Tuniso-Lybienne", "China Merchants Bank", "La Poste"];

const B2B_CIVILITES = ["S.A", "S.A.R.L", "S.U.A.R.L"];

const DEFAULT_FORM = {
  nomPrenom: "",
  numeroTelephone: "",
  numeroTelephone2: "",
  email: "",
  fax: "",
  nomSubClient: "",
  adresse: "",
  cin: "",
  typeCompany: "",
  codePostal: "",
  uniqueNumber: "",
  remarque: "",
  categorie: "B2C",
  famille: "Client B2C",
  civilite: "Pers-Phys",
  modeReglement: "",
  banque: "",
};

export function ClientFormDialog({ onCreated, onClose }: { onCreated: (c: any) => void; onClose: () => void }) {
  const { toast } = useToast();
  const { data: clients = [] } = useClients();
  const createClient = useCreateClient();

  const nextUniqueNumber = useMemo(() => {
    if (!clients || clients.length === 0) return "411100001";
    const maxNum = Math.max(0, ...clients.filter((c: any) => c.uniqueNumber).map((c: any) => parseInt(c.uniqueNumber, 10) || 0));
    return String(maxNum + 1).padStart(9, "0");
  }, [clients]);

  const [form, setForm] = useState({ ...DEFAULT_FORM, uniqueNumber: nextUniqueNumber });

  // If clients load after the dialog opens, refresh the suggested number while the field is still empty/unchanged.
  useEffect(() => {
    setForm(f => (f.uniqueNumber === "" || f.uniqueNumber === DEFAULT_FORM.uniqueNumber ? { ...f, uniqueNumber: nextUniqueNumber } : f));
  }, [nextUniqueNumber]);

  const handleCiviliteChange = (v: string) => {
    const isB2B = B2B_CIVILITES.includes(v);
    setForm(f => ({ ...f, civilite: v, famille: isB2B ? "CLIENT B2B" : "Client B2C" }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const payload = { ...form, uniqueNumber: form.uniqueNumber || nextUniqueNumber };
      const created = await createClient.mutateAsync(payload as any);
      toast({ title: "Client créé", description: created.nomPrenom });
      onCreated(created);
    } catch (err: any) {
      toast({ title: "Erreur", description: err?.message || "Création impossible", variant: "destructive" });
    }
  };

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="sm:max-w-[650px] rounded-[2rem] border-none shadow-2xl p-8 max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-2xl font-black text-gray-900 uppercase italic tracking-tight flex items-center gap-2">
            <UserPlus className="w-6 h-6 text-red-600" />Créer un client
          </DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="flex flex-col gap-5 py-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Nom / Prénom *</Label><Input value={form.nomPrenom} onChange={e => setForm({ ...form, nomPrenom: e.target.value })} required className="h-11 rounded-xl border-gray-200 font-medium" data-testid="input-cfd-nom" /></div>
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Numéro Unique</Label><Input value={form.uniqueNumber} onChange={e => setForm({ ...form, uniqueNumber: e.target.value })} className="h-11 rounded-xl border-gray-200 font-medium font-mono" placeholder={nextUniqueNumber} data-testid="input-cfd-unique" /></div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Téléphone Principal</Label><Input value={form.numeroTelephone} onChange={e => setForm({ ...form, numeroTelephone: e.target.value })} className="h-11 rounded-xl border-gray-200 font-medium" placeholder="GSM 1" data-testid="input-cfd-tel" /></div>
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Second Téléphone</Label><Input value={form.numeroTelephone2} onChange={e => setForm({ ...form, numeroTelephone2: e.target.value })} className="h-11 rounded-xl border-gray-200 font-medium" placeholder="GSM 2" /></div>
          </div>

          <div className="grid gap-2 bg-slate-50 p-4 rounded-2xl border border-slate-100">
            <Label className="font-bold text-slate-700 uppercase tracking-wider text-[10px] px-1 flex items-center gap-2"><Users className="w-3 h-3" /> Info Sous-Client</Label>
            <Input value={form.nomSubClient} onChange={e => setForm({ ...form, nomSubClient: e.target.value })} className="h-11 rounded-xl border-gray-200 bg-white font-medium" placeholder="Nom du sous-client" />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Catégorie</Label>
              <Select value={form.categorie} onValueChange={v => setForm({ ...form, categorie: v })}>
                <SelectTrigger className="h-11 rounded-xl border-gray-200 font-medium"><SelectValue placeholder="Choisir..." /></SelectTrigger>
                <SelectContent className="rounded-xl">{CATEGORIES.map(c => <SelectItem key={c} value={c} className="rounded-lg font-medium">{c}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Famille</Label>
              <Select value={form.famille} onValueChange={v => setForm({ ...form, famille: v })}>
                <SelectTrigger className="h-11 rounded-xl border-gray-200 font-medium"><SelectValue placeholder="Choisir..." /></SelectTrigger>
                <SelectContent className="rounded-xl">{FAMILLES.map(f => <SelectItem key={f} value={f} className="rounded-lg font-medium">{f}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Civilité</Label>
              <Select value={form.civilite} onValueChange={handleCiviliteChange}>
                <SelectTrigger className="h-11 rounded-xl border-gray-200 font-medium"><SelectValue placeholder="Choisir..." /></SelectTrigger>
                <SelectContent className="rounded-xl">{CIVILITES.map(c => <SelectItem key={c} value={c} className="rounded-lg font-medium">{c}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">CIN / Matricule</Label><Input value={form.cin} onChange={e => setForm({ ...form, cin: e.target.value })} className="h-11 rounded-xl border-gray-200 font-medium" data-testid="input-cfd-cin" /></div>
          </div>

          <div className="grid gap-2">
            <Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Adresse</Label>
            <Input value={form.adresse} onChange={e => setForm({ ...form, adresse: e.target.value })} className="h-11 rounded-xl border-gray-200 font-medium" data-testid="input-cfd-adresse" />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Code Postal</Label><Input value={form.codePostal} onChange={e => setForm({ ...form, codePostal: e.target.value })} className="h-11 rounded-xl border-gray-200 font-medium" /></div>
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Remarque</Label><Input value={form.remarque} onChange={e => setForm({ ...form, remarque: e.target.value })} className="h-11 rounded-xl border-gray-200 font-medium" /></div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Email</Label><Input type="email" value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} className="h-11 rounded-xl border-gray-200 font-medium" placeholder="email@example.com" /></div>
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Fax</Label><Input value={form.fax} onChange={e => setForm({ ...form, fax: e.target.value })} className="h-11 rounded-xl border-gray-200 font-medium" /></div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Mode Règlement</Label>
              <Select value={form.modeReglement} onValueChange={v => setForm({ ...form, modeReglement: v })}>
                <SelectTrigger className="h-11 rounded-xl border-gray-200 font-medium"><SelectValue placeholder="Choisir..." /></SelectTrigger>
                <SelectContent className="rounded-xl">{MODES_REGLEMENT.map(m => <SelectItem key={m} value={m} className="rounded-lg font-medium">{m}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="grid gap-2"><Label className="font-bold text-gray-700 uppercase tracking-wider text-[10px] px-1">Banque</Label>
              <Select value={form.banque} onValueChange={v => setForm({ ...form, banque: v })}>
                <SelectTrigger className="h-11 rounded-xl border-gray-200 font-medium"><SelectValue placeholder="Choisir..." /></SelectTrigger>
                <SelectContent className="rounded-xl max-h-60">{BANQUES.map(b => <SelectItem key={b} value={b} className="rounded-lg font-medium">{b}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex gap-2 mt-2">
            <Button type="button" variant="outline" onClick={onClose} className="flex-1 h-12 rounded-2xl">Annuler</Button>
            <Button
              type="submit"
              disabled={createClient.isPending || !form.nomPrenom.trim()}
              className="flex-[2] h-12 bg-gradient-to-r from-red-600 to-red-700 text-white font-black uppercase tracking-widest rounded-2xl shadow-lg"
              data-testid="btn-cfd-save"
            >
              {createClient.isPending ? "Création..." : "Enregistrer"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
