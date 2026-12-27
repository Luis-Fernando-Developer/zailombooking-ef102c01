import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { tokenizeCard, validateNewCard, type NewCardInput } from "@/lib/z2payTokenizer";
import { CreditCard, Loader2, Plus, Trash2 } from "lucide-react";

// Cartões salvos do cliente no Zailom Pay/Z2PAY (só dados mascarados aqui).
// Número/CVV são tokenizados no navegador direto na Z2PAY e limpos dos
// campos logo em seguida; ao Booking vai apenas o token.

export type CardType = "credit" | "debit";

export type SavedCard = {
  id: string;
  brand: string | null;
  last4: string;
  holder_name: string | null;
  exp_month: number | null;
  exp_year: number | null;
  status: string;
  card_type?: string | null;
};

const cardTypeLabel = (cardType?: string | null): string | null => {
  const normalized = String(cardType || "").trim().toLowerCase();
  if (normalized === "credit" || normalized === "credit_card") return "Crédito";
  if (normalized === "debit" || normalized === "debit_card") return "Débito";
  return null;
};

export type CardPayer = { name: string; email?: string; phone?: string; cpf_cnpj?: string };

type Props = {
  companyId: string;
  companyName?: string | null;
  mode?: "manage" | "select";
  selectedCardId?: string | null;
  onSelectCard?: (id: string | null) => void;
  onCardsChanged?: (cards: SavedCard[]) => void;
  payerInitial?: CardPayer;
};

export const emptyNewCard: NewCardInput = {
  number: "", holder: "", document: "", cvv: "", expMonth: "", expYear: "",
};

export function NewCardFields({ value, onChange, idPrefix }: {
  value: NewCardInput;
  onChange: (next: NewCardInput) => void;
  idPrefix: string;
}) {
  const set = (patch: Partial<NewCardInput>) => onChange({ ...value, ...patch });
  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-holder`}>Nome impresso no cartão</Label>
        <Input id={`${idPrefix}-holder`} autoComplete="cc-name" value={value.holder}
          onChange={(e) => set({ holder: e.target.value })} required />
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-number`}>Número do cartão</Label>
        <Input id={`${idPrefix}-number`} type="text" autoComplete="cc-number" inputMode="numeric"
          value={value.number} placeholder="0000 0000 0000 0000" required
          onChange={(e) => set({ number: e.target.value.replace(/[^\d ]/g, "").slice(0, 23) })} />
      </div>
      <div className="grid grid-cols-3 gap-3">
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-month`}>Mês</Label>
          <Input id={`${idPrefix}-month`} inputMode="numeric" autoComplete="cc-exp-month" placeholder="MM" required
            value={value.expMonth} onChange={(e) => set({ expMonth: e.target.value.replace(/\D/g, "").slice(0, 2) })} />
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-year`}>Ano</Label>
          <Input id={`${idPrefix}-year`} inputMode="numeric" autoComplete="cc-exp-year" placeholder="AAAA" required
            value={value.expYear} onChange={(e) => set({ expYear: e.target.value.replace(/\D/g, "").slice(0, 4) })} />
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-cvv`}>CVV</Label>
          <Input id={`${idPrefix}-cvv`} type="password" inputMode="numeric" autoComplete="cc-csc" placeholder="•••" required
            value={value.cvv} onChange={(e) => set({ cvv: e.target.value.replace(/\D/g, "").slice(0, 4) })} />
        </div>
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-document`}>CPF/CNPJ do titular</Label>
        <Input id={`${idPrefix}-document`} inputMode="numeric" required
          value={value.document} onChange={(e) => set({ document: e.target.value.replace(/\D/g, "").slice(0, 14) })} />
      </div>
    </div>
  );
}

async function callWallet(companyId: string, action: string, extra: Record<string, unknown> = {}) {
  const { data, error } = await supabase.functions.invoke("client-payment-methods", {
    body: { action, company_id: companyId, ...extra },
  });
  if (error) {
    const context = (error as any)?.context;
    if (context && typeof context.json === "function") {
      try {
        const payload = await context.json();
        if (payload?.error) throw new Error(String(payload.error));
      } catch (e) {
        if (e instanceof Error && e.message !== error.message) throw e;
      }
    }
    throw new Error(error.message || "Não foi possível concluir a operação.");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

export function SavedCardsWallet({ companyId, companyName, mode = "manage", selectedCardId = null, onSelectCard, onCardsChanged, payerInitial }: Props) {
  const { toast } = useToast();
  const [cards, setCards] = useState<SavedCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [form, setForm] = useState<NewCardInput>(emptyNewCard);
  const [cardType, setCardType] = useState<CardType>("credit");
  const [fetchedCompanyName, setFetchedCompanyName] = useState("");
  const displayCompanyName = (companyName || fetchedCompanyName || "").trim();
  const didInitialSelection = useRef(false);
  const callbacks = useRef({ onSelectCard, onCardsChanged });
  callbacks.current = { onSelectCard, onCardsChanged };

  const loadCards = useCallback(async () => {
    setLoading(true);
    try {
      const data = await callWallet(companyId, "list-cards");
      const list = (Array.isArray(data?.cards) ? data.cards : []) as SavedCard[];
      setCards(list);
      setLoadError(null);
      callbacks.current.onCardsChanged?.(list);
      if (mode === "select" && !didInitialSelection.current) {
        didInitialSelection.current = true;
        const first = list.find((card) => card.status === "active") ?? list[0];
        if (first) callbacks.current.onSelectCard?.(first.id);
      }
    } catch (error: any) {
      setCards([]);
      setLoadError(error?.message || "Não foi possível carregar seus cartões.");
    } finally {
      setLoading(false);
    }
  }, [companyId, mode]);

  useEffect(() => { void loadCards(); }, [loadCards]);

  // Nome da empresa atual para o aviso do formulário. Quem já tem o nome
  // (ex.: Meu Perfil) passa por prop; no checkout, busca pelo companyId.
  useEffect(() => {
    if (companyName?.trim() || !companyId) return;
    let cancelled = false;
    supabase.from("companies").select("name").eq("id", companyId).maybeSingle()
      .then(({ data }) => { if (!cancelled && data?.name) setFetchedCompanyName(data.name); });
    return () => { cancelled = true; };
  }, [companyId, companyName]);

  useEffect(() => {
    if (selectedCardId && cards.length && !cards.some((card) => card.id === selectedCardId)) {
      callbacks.current.onSelectCard?.(null);
    }
  }, [cards, selectedCardId]);

  const saveCard = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const invalid = validateNewCard(form);
    if (invalid) {
      toast({ title: "Confira os dados do cartão", description: invalid, variant: "destructive" });
      return;
    }
    setSaving(true);
    const selectedCardType = cardType;
    try {
      const token = await tokenizeCard(companyId, form);
      // Número/CVV fora da tela antes de qualquer chamada ao Booking.
      setForm(emptyNewCard);
      const data = await callWallet(companyId, "save-card", {
        token,
        // Tipo escolhido pelo cliente. O contrato atual com o Pay ainda é
        // só { token, payer }: persistir/devolver card_type é pendência
        // do backend (client-payment-methods + Pay), sem afetar o token.
        card_type: selectedCardType,
        payer: {
          name: payerInitial?.name || form.holder.trim(),
          email: payerInitial?.email || undefined,
          phone: payerInitial?.phone || undefined,
          document: form.document.replace(/\D/g, ""),
        },
      });
      setDialogOpen(false);
      if (data?.card?.id) onSelectCard?.(data.card.id);
      toast({ title: "Cartão salvo", description: "O cartão foi salvo com segurança na sua carteira." });
      await loadCards();
    } catch (error: any) {
      setForm((current) => ({ ...current, number: "", cvv: "" }));
      toast({ title: "Não foi possível salvar o cartão", description: error?.message || "Tente novamente.", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const removeCard = async (card: SavedCard) => {
    if (removingId) return;
    if (!window.confirm(`Remover o cartão ${card.brand || ""} •••• ${card.last4} da sua carteira?`)) return;
    setRemovingId(card.id);
    try {
      await callWallet(companyId, "delete-card", { card_id: card.id });
      if (selectedCardId === card.id) onSelectCard?.(null);
      toast({ title: "Cartão removido da carteira" });
      await loadCards();
    } catch (error: any) {
      toast({ title: "Erro", description: error?.message || "Não foi possível remover o cartão.", variant: "destructive" });
    } finally {
      setRemovingId(null);
    }
  };

  const openDialog = () => {
    setForm({ ...emptyNewCard, holder: payerInitial?.name || "", document: (payerInitial?.cpf_cnpj || "").replace(/\D/g, "") });
    setCardType("credit");
    setDialogOpen(true);
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {mode === "manage"
            ? "Sua carteira guarda apenas os dados mascarados do cartão."
            : "Selecione um cartão salvo ou use um novo cartão."}
        </p>
        <Button type="button" size="sm" variant={mode === "manage" ? "default" : "outline"} onClick={openDialog}>
          <Plus className="mr-2 h-4 w-4" /> Adicionar cartão
        </Button>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-6 text-sm text-muted-foreground">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Carregando cartões…
        </div>
      ) : loadError ? (
        <div className="rounded-xl border border-dashed p-4 text-center space-y-2">
          <p className="text-sm text-muted-foreground">{loadError}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void loadCards()}>Tentar novamente</Button>
        </div>
      ) : (
        <RadioGroup
          value={selectedCardId || "__new_card__"}
          onValueChange={(id) => onSelectCard?.(id === "__new_card__" ? null : id || null)}
          className="space-y-2"
        >
          {cards.map((card) => (
            <div key={card.id} className="flex items-center gap-3 rounded-xl border p-3">
              {mode === "select" && <RadioGroupItem value={card.id} id={`saved-card-${card.id}`} disabled={card.status !== "active"} />}
              <CreditCard className="h-5 w-5 shrink-0 text-primary" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  <span>{card.brand || "Cartão"} •••• {card.last4}</span>
                  {cardTypeLabel(card.card_type) && <Badge variant="secondary">{cardTypeLabel(card.card_type)}</Badge>}
                  {card.status !== "active" && <Badge variant="secondary">Inativo</Badge>}
                </div>
                <p className="text-xs text-muted-foreground">
                  {[card.holder_name,
                    card.exp_month && card.exp_year
                      ? `Validade ${String(card.exp_month).padStart(2, "0")}/${card.exp_year}` : null,
                  ].filter(Boolean).join(" · ") || "Dados mascarados"}
                </p>
              </div>
              {mode === "manage" && (
                <Button type="button" variant="ghost" size="icon" title="Remover cartão"
                  disabled={removingId === card.id} onClick={() => void removeCard(card)}>
                  {removingId === card.id
                    ? <Loader2 className="h-4 w-4 animate-spin" />
                    : <Trash2 className="h-4 w-4 text-destructive" />}
                </Button>
              )}
            </div>
          ))}
          {mode === "select" && (
            <div className="flex items-center gap-3 rounded-xl border p-3">
              <RadioGroupItem value="__new_card__" id="saved-card-new" />
              <div className="min-w-0 flex-1">
                <Label htmlFor="saved-card-new" className="cursor-pointer text-sm font-medium">Usar um novo cartão</Label>
                <p className="text-xs text-muted-foreground">Informar os dados agora, com opção de salvar</p>
              </div>
            </div>
          )}
          {mode === "manage" && !cards.length && (
            <div className="rounded-xl border border-dashed p-6 text-center">
              <CreditCard className="mx-auto mb-3 h-8 w-8 text-muted-foreground opacity-40" />
              <p className="text-sm text-muted-foreground">Nenhum cartão salvo ainda.</p>
              <Button type="button" variant="outline" size="sm" className="mt-3" onClick={openDialog}>
                Adicionar primeiro cartão
              </Button>
            </div>
          )}
        </RadioGroup>
      )}

      <Dialog open={dialogOpen} onOpenChange={(open) => { setDialogOpen(open); if (!open) setForm(emptyNewCard); }}>
        <DialogContent className="max-h-[90vh] w-[calc(100vw-2rem)] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Adicionar cartão</DialogTitle>
            <DialogDescription>
              Os dados do cartão são validados direto pelo provedor de pagamento, no seu navegador.
              A {displayCompanyName || "empresa"} não recebe nem armazena o número completo nem o código de segurança.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={saveCard} className="space-y-4">
            <div className="space-y-2">
              <Label>Tipo do cartão</Label>
              <RadioGroup
                value={cardType}
                onValueChange={(value) => setCardType(value as CardType)}
                className="grid grid-cols-2 gap-2"
                aria-label="Tipo do cartão"
              >
                {([
                  { value: "credit", label: "Crédito" },
                  { value: "debit", label: "Débito" },
                ] as const).map((option) => (
                  <label
                    key={option.value}
                    htmlFor={`saved-card-type-${option.value}`}
                    className={`flex cursor-pointer items-center gap-2 rounded-lg border p-3 text-sm ${cardType === option.value ? "border-primary bg-primary/5 font-medium" : ""}`}
                  >
                    <RadioGroupItem value={option.value} id={`saved-card-type-${option.value}`} />
                    {option.label}
                  </label>
                ))}
              </RadioGroup>
            </div>
            <NewCardFields value={form} onChange={setForm} idPrefix="saved-card" />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setDialogOpen(false)} disabled={saving}>Cancelar</Button>
              <Button type="submit" disabled={saving}>
                {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Salvar cartão
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
