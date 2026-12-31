import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { Loader2, QrCode, CreditCard, Receipt, CheckCircle2, Copy } from "lucide-react";
import { PixQrCode } from "@/components/booking/PixQrCode";
import { Checkbox } from "@/components/ui/checkbox";
import { SavedCardsWallet, NewCardFields, emptyNewCard } from "@/components/client/SavedCardsWallet";
import { tokenizeCard, validateNewCard, type NewCardInput } from "@/lib/z2payTokenizer";
import { getButtonStyles, getTypographyStyles } from "@/components/business/personalization/utils";

// interface BookingData {
//   company_id: string;
//   employee_id: string;
//   service_id?: string;
//   combo_id?: string;
//   booking_time: string;
//   start_time: string;
//   end_time: string;
//   booking_date: string;
//   duration_minutes: number;
//   price: number;
//   notes?: string;
//   client_id: string;
//   booking_status?: string;
// }

interface BookingData {
  company_id: string;
  employee_id: string;
  service_id?: string | null;
  combo_id?: string | null;
  booking_time: string;
  start_time: string;
  end_time: string;
  booking_date: string;
  duration_minutes: number;
  price: number;
  notes?: string;
  client_id: string;
  booking_status?: string;
  availability_service_id?: string | null;
  company_slug?: string;
}

// interface Props {
//   open: boolean;
//   onClose: () => void;
//   bookingId?: string;
//   companyId: string;
//   amount: number;
//   payerInitial: { name: string; email?: string; phone?: string; cpf_cnpj?: string };
//   // onPaid: () => void;
//   onPaid: (paymentId: string, holdId: string | null) => Promise<boolean> | boolean;
//   allowPayLater?: boolean;
//   onPayLater?: () => void;
//   /** Dados para criar booking novo quando bookingId não é fornecido */
//   bookingData?: BookingData;
// }
interface Props {
  open: boolean;
  onClose: () => void;
  bookingId?: string;
  companyId: string;
  amount: number;
  payerInitial: {
    name: string;
    email?: string;
    phone?: string;
    cpf_cnpj?: string;
  };
  onPaid: (paymentId: string, holdId: string | null) => Promise<boolean> | boolean;
  allowPayLater?: boolean;
  onPayLater?: () => void;
  onSlotUnavailable?: () => void;
  onBookingUnavailable?: () => void;
  onPaymentCreated?: (payment: any) => void;
  bookingData?: BookingData;
  couponCode?: string | null;
  theme?: any;
}

const ICON: Record<string, any> = { PIX: QrCode, CREDIT_CARD: CreditCard, DEBIT_CARD: CreditCard, BOLETO: Receipt };
const LABEL: Record<string, string> = { PIX: "PIX", CREDIT_CARD: "Cartão de Crédito", DEBIT_CARD: "Cartão de Débito", BOLETO: "Boleto" };
const KEY_TO_METHOD: Record<string, string> = { pix: "PIX", credit_card: "CREDIT_CARD", debit_card: "DEBIT_CARD", boleto: "BOLETO" };

export function BookingPaymentDialog({ open, onClose, bookingId, companyId, amount, payerInitial, onPaid, allowPayLater, onPayLater, onSlotUnavailable, onBookingUnavailable, onPaymentCreated, bookingData, couponCode, theme }: Props) {
  const { toast } = useToast();
  const [methods, setMethods] = useState<string[]>([]);
  // Débito não existe online (sem tokenização/salvo na Z2PAY): se a
  // empresa marcou débito, ele não vira opção aqui — só o aviso de
  // que débito é no local, na maquininha.
  const [debitOffered, setDebitOffered] = useState(false);
  const [selected, setSelected] = useState<string>("PIX");
  const [payer, setPayer] = useState(payerInitial);
  const [loading, setLoading] = useState(false);
  const [payment, setPayment] = useState<any>(null);
  const [isPaid, setIsPaid] = useState(false);
  // Pagamento recebido NÃO é agendamento confirmado: sucesso/redirect só
  // depois que onPaid cria/confirma o booking no servidor.
  const [confirmingBooking, setConfirmingBooking] = useState(false);
  const [bookingConfirmed, setBookingConfirmed] = useState(false);
  // Desfecho terminal sem pagamento (cancelado/falho/estornado): para o
  // polling e avisa, em vez de aguardar confirmação para sempre.
  const [outcome, setOutcome] = useState<string | null>(null);
  const [activeBookingId, setActiveBookingId] = useState<string | undefined>(bookingId);
  const [holdId, setHoldId] = useState<string | null>(null);
  const [holdExpiresAt, setHoldExpiresAt] = useState<string | null>(null);
  const [holdSecondsLeft, setHoldSecondsLeft] = useState<number | null>(null);
  // Cartão: salvo selecionado ou novo (tokenizado no navegador; PAN/CVV
  // nunca vão ao Booking). selectedCardId null = informar um novo cartão.
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [newCard, setNewCard] = useState<NewCardInput>(emptyNewCard);
  const [saveNewCard, setSaveNewCard] = useState(true);
  const isCardMethod = selected === "CREDIT_CARD";
  const t = theme || {};
  const modalBg = t.modal_background_type === "gradient" && t.modal_background_gradient
    ? `linear-gradient(${t.modal_background_gradient.angle || 0}deg, ${(t.modal_background_gradient.colors || []).join(", ")})`
    : t.modal_background_color || undefined;
  const btnStyle = (cfg: any) => (cfg ? getButtonStyles(cfg) : undefined);
  const inputStyle: React.CSSProperties = {
    background: t.input_background_color || undefined,
    color: t.input_text_color || undefined,
    borderColor: t.input_border_color || undefined,
    borderRadius: t.input_border_radius != null ? `${t.input_border_radius}px` : undefined,
  };
  const mutedStyle: React.CSSProperties = { color: t.modal_muted_color || t.hint_color || undefined };
  const spinClass = t.loading_animation === "none" ? "" : t.loading_animation === "pulse" ? "animate-pulse" : "animate-spin";

  // Mantém activeBookingId em sync com prop
  useEffect(() => {
    if (bookingId) setActiveBookingId(bookingId);
  }, [bookingId]);

  useEffect(() => {
    if (!open) return;
    setActiveBookingId(bookingId);
    setSelectedCardId(null);
    setNewCard({ ...emptyNewCard, holder: payerInitial.name || "", document: (payerInitial.cpf_cnpj || "").replace(/\D/g, "") });
    setSaveNewCard(true);
    (async () => {
      const { data } = await supabase
        .from("company_payment_settings")
        .select("accepted_methods,payment_mode,wallet_public_code,online_wallet_code")
        .eq("company_id", companyId)
        .maybeSingle();
      const linked = !!data?.wallet_public_code && !!data?.online_wallet_code && String(data.online_wallet_code).toUpperCase() === String(data.wallet_public_code).toUpperCase();
      if (!data || data.payment_mode === "none" || !linked) { setMethods([]); setDebitOffered(false); return; }
      const acc = (data.accepted_methods || {}) as Record<string, boolean>;
      const all = Object.entries(acc).filter(([, v]) => v).map(([k]) => KEY_TO_METHOD[k]).filter(Boolean);
      setDebitOffered(all.includes("DEBIT_CARD"));
      const list = all.filter((m) => m !== "DEBIT_CARD");
      setMethods(list);
      if (list.length) setSelected(list[0]);
    })();
  }, [open, companyId]);


  useEffect(() => {
    if (!holdExpiresAt || !open) return;
    const update = () => {
      const seconds = Math.max(0, Math.ceil((new Date(holdExpiresAt).getTime() - Date.now()) / 1000));
      setHoldSecondsLeft(seconds);
      if (seconds <= 0) {
        setHoldId(null);
      }
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [holdExpiresAt, open]);

  const finishPaidBooking = async (paymentId: string, paidHoldId: string | null) => {
    setIsPaid(true);
    setConfirmingBooking(true);
    setOutcome(null);
    try {
      const done = await onPaid(paymentId, paidHoldId);
      if (done) {
        setBookingConfirmed(true);
        toast({ title: "Pagamento confirmado!", description: "Seu agendamento foi validado." });
        setTimeout(() => onClose(), 800);
        return true;
      }
      setOutcome("Pagamento recebido, mas o agendamento ainda não foi concluído. Não pague de novo: toque em Concluir agendamento.");
      return false;
    } catch {
      setOutcome("Pagamento recebido, mas o agendamento ainda não foi concluído. Não pague de novo: toque em Concluir agendamento.");
      return false;
    } finally {
      setConfirmingBooking(false);
    }
  };

  useEffect(() => {
  if (!payment?.id || isPaid || outcome || !open) return;

    let isSubscribed = true;
  
    const confirm = async () => {
      if (!isSubscribed) return;
      isSubscribed = false;
      clearInterval(t);
      await finishPaidBooking(payment.id, holdId);
    };

    const t = setInterval(async () => {
      if (!isSubscribed) return;
  
      try {
        const { data, error } = await supabase.functions.invoke(
          "booking-payment-status",
          {
            body: {
              payment_id: payment.id,
              provider: payment.provider || null,
              booking_id: activeBookingId ?? bookingId ?? null,
              company_id: companyId,
            },
          }
        );
  
        if (error) {
          console.error(
            "[PAYMENT_DIALOG] Status error:",
            error.message
          );
          return;
        }
  
        if ((data as any)?.is_paid) {
          console.log(
            "[PAYMENT_DIALOG] PAYMENT CONFIRMED",
            payment.id
          );

          confirm();
          return;
        }

        const status = String((data as any)?.payment_status || "").toLowerCase();
        if (["cancelled", "canceled", "expired", "failed", "refused", "refunded"].includes(status)) {
          isSubscribed = false;
          clearInterval(t);
          const message = status === "refunded"
            ? "Este pagamento foi estornado. Gere um novo pagamento para concluir o agendamento."
            : status === "failed" || status === "refused"
              ? "O pagamento não foi aprovado. Gere um novo pagamento para tentar de novo."
              : "Esta cobrança foi cancelada ou expirou. Gere um novo pagamento para concluir o agendamento.";
          setOutcome(message);
          toast({ title: "Pagamento não concluído", description: message, variant: "destructive" });
        }
      } catch (err) {
        console.error(
          "[PAYMENT_DIALOG] Poll exception:",
          err
        );
      }
    }, 2000);
  
    return () => {
      isSubscribed = false;
      clearInterval(t);
    };
  }, [payment?.id, isPaid, outcome, open, onPaid, onClose, toast]);
  
  /**
   * Cria o booking via admin-create-booking (quando ainda não existe).
   * Retorna o ID do booking criado.
   */
  async function createBooking(): Promise<string> {
    if (!bookingData) throw new Error("bookingData é necessário para criar o booking");

    // Validação defensiva dos campos obrigatórios
    const required: (keyof BookingData)[] = ['company_id', 'client_id', 'employee_id', 'booking_date', 'booking_time'];
    const missing = required.filter((f) => !bookingData[f]);
    if (missing.length) {
      throw new Error(`Campos obrigatórios faltando no bookingData: ${missing.join(', ')}`);
    }

    // Calcula start_time e end_time em ISO se não vierem prontos
    const rawTime = (bookingData.start_time || bookingData.booking_time || '00:00:00').toString().slice(0, 8);
    const datePart = bookingData.booking_date;
    const startTs = `${datePart}T${rawTime}:00-03:00`;
    const duration = Number(bookingData.duration_minutes) || 60;
    const endTs = new Date(new Date(startTs).getTime() + duration * 60000).toISOString();

    const { data, error } = await supabase.functions.invoke("admin-create-booking", {
      method: "POST",
      body: {
        company_id: bookingData.company_id,
        company_slug: bookingData.company_slug || "",
        service_id: bookingData.service_id || null,
        combo_id: bookingData.combo_id || null,
        employee_id: bookingData.employee_id,
        booking_date: bookingData.booking_date,
        booking_time: bookingData.booking_time,
        start_time: startTs,
        end_time: endTs,
        duration_minutes: bookingData.duration_minutes,
        price: bookingData.price,
        client_id: bookingData.client_id,
        notes: bookingData.notes || "",
        booking_status: bookingData.booking_status || "pending",
      },
    });

    if (error) throw new Error(error.message || "Erro ao criar agendamento");
    if ((data as any)?.error) throw new Error((data as any).error);

    const bookingId = (data as any)?.booking_id || (data as any)?.id;
    if (!bookingId) throw new Error("admin-create-booking não retornou booking_id");
    return bookingId;
  }

  async function generate() {
    if (loading) return;
    setLoading(true);
    let generatedHoldId: string | null = holdId;
    try {
      if (!bookingData) throw new Error("Dados do agendamento não encontrados.");
      if (isCardMethod && !selectedCardId) {
        const invalid = validateNewCard(newCard);
        if (invalid) throw new Error(invalid);
      }

      // Existem dois cenários diferentes:
      // 1) checkout online direto: ainda não existe booking -> criamos um hold temporário.
      // 2) "Pagar no local" -> o booking pending já existe e já ocupa o slot.
      // Nesse segundo caso NÃO podemos criar outro hold: o próprio booking é a reserva.
      let currentHoldId = holdId;

      if (!bookingId && !currentHoldId) {
        const { data: hold, error: holdError } = await supabase.rpc("create_online_booking_hold", {
          p_company_id: bookingData.company_id,
          p_employee_id: bookingData.employee_id,
          p_service_id: bookingData.availability_service_id || bookingData.service_id || null,
          p_client_id: bookingData.client_id,
          p_booking_date: bookingData.booking_date,
          p_booking_time: bookingData.booking_time,
          p_start_time: bookingData.start_time,
          p_end_time: bookingData.end_time,
          p_hold_minutes: 10,
          p_combo_id: bookingData.combo_id || null,
        });

        if (holdError) {
          const detail = String((holdError as any).details || "");
          const rawMessage = String(holdError.message || "");
          const slotConflict = detail.includes("slot_already_held") || rawMessage.toLowerCase().includes("acabou de ser reservado");
          const unavailable = /assinatura|plano|limite|suspens|subscription|plan_limit|booking_unavailable|agendamentos online temporariamente indispon/i.test(`${detail} ${rawMessage}`);
          const message = unavailable
            ? "Esta empresa não está realizando agendamentos online no momento."
            : slotConflict
            ? "Esse horário acabou de ser reservado por outra pessoa. Escolha outro horário."
            : rawMessage || "Não foi possível reservar este horário.";
          if (unavailable) onBookingUnavailable?.();
          if (slotConflict) onSlotUnavailable?.();
          throw new Error(message);
        }

        const row = Array.isArray(hold) ? hold[0] : hold;
        currentHoldId = row?.hold_id;
        if (!currentHoldId) throw new Error("O servidor não retornou o hold do horário.");

        generatedHoldId = currentHoldId;
        setHoldId(currentHoldId);
        setHoldExpiresAt(row.expires_at);
      }

      // Tokeniza direto na Z2PAY (navegador) e limpa número/CVV da tela
      // antes de chamar o Booking, que recebe só token ou card_id salvo.
      let card: Record<string, unknown> | null = null;
      if (isCardMethod) {
        if (selectedCardId) {
          card = { card_id: selectedCardId };
        } else {
          const token = await tokenizeCard(companyId, newCard);
          setNewCard(emptyNewCard);
          card = { token, save: saveNewCard, card_type: "credit" };
        }
      }

      const attemptCreatePayment = async () => {
        const { data, error } = await supabase.functions.invoke("booking-create-payment", {
          body: {
            card,
            // Se o booking já existe (ex.: Pagar no local -> Pagar agora),
            // ele é a fonte de verdade e o pagamento fica vinculado a ele.
            booking_id: bookingId || null,
            company_id: companyId,
            method: selected,
            payer,
            amount,
            hold_id: currentHoldId || null,
            coupon_code: couponCode || null,
            bookingData: bookingData,
          },
        });
        if (error) {
          let serverMessage = error.message || "Erro ao gerar pagamento";
          try {
            const response = (error as any)?.context;
            if (response && typeof response.json === "function") {
              const payload = await response.clone === "function" ? await response.clone().json() : await response.json();
              if (payload?.error) serverMessage = String(payload.error);
              else if (payload?.error_code) serverMessage = `Não foi possível gerar o pagamento agora (código: ${String(payload.error_code)}). Tente novamente.`;
            }
          } catch {
            // Mantém a mensagem original quando a resposta da Edge Function não puder ser lida.
          }
          throw new Error(serverMessage);
        }
        if ((data as any)?.error) throw new Error((data as any).error);
        return data;
      };
      let data: any;
      try {
        data = await attemptCreatePayment();
      } catch (firstError) {
        // A cobrança pode ter nascido no servidor e a resposta ter se
        // perdido (rede/função): com hold vivo, uma segunda chamada
        // idempotente recupera a MESMA cobrança pelo hold em vez de
        // mostrar erro genérico e abandonar um pagamento já pago.
        if (!currentHoldId) throw firstError;
        await new Promise((resolve) => setTimeout(resolve, 800));
        data = await attemptCreatePayment();
      }
      const createdPayment = (data as any).payment;
      setOutcome(null);
      setPayment(createdPayment);
      onPaymentCreated?.(createdPayment);
      // Cobrança que já nasce paga/cancelada/falha não mostra checkout como
      // pendente: paga confirma na hora, terminal avisa o desfecho.
      const createdStatus = String(createdPayment?.status || "").toLowerCase();
      if (["confirmed", "paid", "received"].includes(createdStatus)) {
        await finishPaidBooking(createdPayment.id, currentHoldId || null);
      } else if (["cancelled", "canceled", "expired", "failed", "refused", "refunded"].includes(createdStatus)) {
        const message = createdStatus === "refunded"
          ? "Este pagamento foi estornado. Gere um novo pagamento para concluir o agendamento."
          : createdStatus === "failed" || createdStatus === "refused"
            ? "O pagamento não foi aprovado. Gere um novo pagamento para tentar de novo."
            : "Esta cobrança foi cancelada ou expirou. Gere um novo pagamento para concluir o agendamento.";
        setOutcome(message);
        toast({ title: "Pagamento não concluído", description: message, variant: "destructive" });
      }
    } catch (e: any) {
      setNewCard((current) => ({ ...current, number: "", cvv: "" }));
      const raw = String(e?.message || "");
      const unavailable = /assinatura|plano|limite|suspens|subscription|plan_limit|booking_unavailable|agendamentos online temporariamente indispon/i.test(raw);
      if (unavailable) onBookingUnavailable?.();
      const knownPt = (/[áàâãéêíóôõúç]|horário|pagamento|cartão|empresa|reserva/i.test(raw) && !/enum|invalid input|sql|function|relation|column/i.test(raw)) || raw.includes("(código:");
      const message = unavailable ? "Esta empresa não está realizando agendamentos online no momento." : knownPt ? raw : "Não foi possível gerar o pagamento agora. Tente novamente em instantes.";
      // Erro ao gerar não consome o slot nem some em toast: o motivo fica
      // na tela e a reserva continua valendo até o contador acabar, para
      // tentar de novo no mesmo horário (mesma referência idempotente).
      // Sem reserva viva, libera para o horário voltar.
      if (generatedHoldId && !bookingId && unavailable) {
        await supabase.rpc("release_booking_slot_hold", { p_hold_id: generatedHoldId }).catch(() => null);
        setHoldId(null); setHoldExpiresAt(null); setHoldSecondsLeft(null);
      }
      setOutcome(generatedHoldId && !unavailable ? `${message} Seu horário continua reservado enquanto o contador estiver rodando — toque em Gerar novo pagamento para tentar de novo.` : message);
      toast({ title: "Erro", description: message, variant: "destructive" });
    } finally { setLoading(false); }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-md max-h-[92vh] overflow-y-auto" style={{ background: modalBg, color: t.modal_text_color || undefined, borderColor: t.modal_border_color || undefined, borderRadius: t.modal_border_radius != null ? `${t.modal_border_radius}px` : undefined }}>
        <DialogHeader>
          <DialogTitle style={getTypographyStyles(t.modal_title_typography)}>Pagamento do agendamento</DialogTitle>
          <DialogDescription style={mutedStyle}>
            Valor: <strong>R$ {Number(payment?.amount ?? amount).toFixed(2)}</strong>
            {holdSecondsLeft != null && holdSecondsLeft > 0 && (
              <span className="block mt-1 text-amber-600 font-medium" style={{ color: t.countdown_color || undefined }}>
                Horário reservado para você por {Math.floor(holdSecondsLeft / 60)}:{String(holdSecondsLeft % 60).padStart(2, "0")}
              </span>
            )}
            {holdSecondsLeft === 0 && (
              <span className="block mt-1 text-destructive font-medium">
                O tempo da reserva terminou. O horário foi liberado.
              </span>
            )}
          </DialogDescription>
        </DialogHeader>

        {bookingConfirmed ? (
          <div className="py-8 flex flex-col items-center justify-center space-y-4 text-center">
            <div className="w-16 h-16 bg-green-500/10 rounded-full flex items-center justify-center" style={{ background: t.success_icon_background_color || undefined }}>
              <CheckCircle2 className="w-10 h-10 text-green-500" style={{ color: t.success_icon_color || undefined }} />
            </div>
            <div className="space-y-2">
              <h3 className="text-xl font-semibold text-green-500" style={{ color: t.success_icon_color || undefined }}>Pagamento concluído!</h3>
              <p className="text-sm text-muted-foreground">
                Seu agendamento foi confirmado com sucesso.
                <br />
                Redirecionando...
              </p>
            </div>
          </div>
        ) : confirmingBooking ? (
          <div className="py-8 flex flex-col items-center justify-center space-y-4 text-center" role="status">
            <Loader2 className={`w-10 h-10 ${spinClass} text-primary`} style={{ color: t.spinner_color || undefined }} />
            <div className="space-y-2">
              <h3 className="text-xl font-semibold">Pagamento recebido</h3>
              <p className="text-sm text-muted-foreground">Confirmando seu agendamento… Não pague de novo.</p>
            </div>
          </div>
        ) : (
          <>
            {outcome && (
              <div className="space-y-3 text-center">
                <p className="text-sm text-destructive font-medium">{outcome}</p>
                {isPaid && payment ? (
                  <Button className="w-full" style={btnStyle(t.primary_button)} disabled={confirmingBooking} onClick={() => finishPaidBooking(payment.id, holdId)}>
                    {confirmingBooking && <Loader2 className={`w-4 h-4 mr-2 ${spinClass}`} style={{ color: t.spinner_color || undefined }} />}
                    Concluir agendamento
                  </Button>
                ) : (
                  <Button className="w-full" style={btnStyle(t.primary_button)} onClick={() => { setOutcome(null); setPayment(null); }}>
                    Gerar novo pagamento
                  </Button>
                )}
              </div>
            )}

            {!outcome && !methods.length && (
              <p className="text-sm text-muted-foreground">
                {amount === 0
                  ? "Este benefício é gratuito. Confirme para reservar seu horário."
                  : debitOffered
                    ? "Cartão de débito não é aceito no pagamento online: débito só no local, na maquininha da empresa. Online, esta empresa não tem outro método ativo no momento."
                    : "Esta empresa não aceita pagamento online."}
              </p>
            )}

            {!outcome && !payment && methods.length > 0 && (
              <div className="space-y-4">
                <div>
                  <Label style={getTypographyStyles(t.input_label_typography)}>Escolha o método</Label>
                  <RadioGroup value={selected} onValueChange={setSelected} className="grid grid-cols-2 gap-2 mt-2">
                    {methods.map((m) => {
                      const Icon = ICON[m];
                      return (
                        <label key={m} className={`flex items-center gap-2 p-3 border rounded-lg cursor-pointer ${selected === m ? "border-primary bg-primary/5" : ""}`}
                          style={{
                            background: selected === m ? (t.method_selected_background_color || undefined) : (t.method_background_color || undefined),
                            color: selected === m ? (t.method_selected_text_color || undefined) : (t.method_text_color || undefined),
                            borderColor: selected === m ? (t.method_selected_border_color || undefined) : (t.method_border_color || undefined),
                            borderRadius: t.method_border_radius != null ? `${t.method_border_radius}px` : undefined,
                          }}>
                          <RadioGroupItem value={m} className="sr-only" />
                          <Icon className="w-4 h-4" /> <span className="text-sm">{LABEL[m]}</span>
                        </label>
                      );
                    })}
                  </RadioGroup>
                  {debitOffered && (
                    <p className="mt-2 text-xs text-muted-foreground" role="note" style={mutedStyle}>
                      Cartão de débito não é aceito no pagamento online: débito só
                      no local, na maquininha da empresa. Online, use um dos
                      métodos acima.
                    </p>
                  )}
                </div>


                {isCardMethod && (
                  <div className="space-y-3">
                    <SavedCardsWallet
                      companyId={companyId}
                      mode="select"
                      selectedCardId={selectedCardId}
                      onSelectCard={setSelectedCardId}
                      payerInitial={payer}
                    />
                    {!selectedCardId && (
                      <div className="space-y-3 rounded-xl border p-3" style={{ borderColor: t.input_border_color || undefined, borderRadius: t.input_border_radius != null ? `${t.input_border_radius}px` : undefined, background: t.input_background_color || undefined, color: t.input_text_color || undefined }}>
                        <NewCardFields value={newCard} onChange={setNewCard} idPrefix="checkout-card" />
                        <label className="flex items-center gap-2 text-sm cursor-pointer">
                          <Checkbox checked={saveNewCard} onCheckedChange={(v) => setSaveNewCard(v === true)} />
                          Salvar este cartão de crédito para os próximos pagamentos
                        </label>
                        <p className="text-xs text-muted-foreground" style={mutedStyle}>
                          Só cartão de crédito pode ser salvo. Débito só no local, na
                          maquininha da empresa. Se este pagamento for aprovado, o
                          cartão fica salvo; se for recusado, ele não é salvo. Os
                          dados do cartão são validados direto pelo provedor de
                          pagamento, no seu navegador.
                        </p>
                      </div>
                    )}
                  </div>
                )}

                <div className="space-y-2">
                  <Label style={getTypographyStyles(t.input_label_typography)}>CPF/CNPJ do pagador</Label>
                  <Input
                    style={inputStyle}
                    value={payer.cpf_cnpj || ""}
                    onChange={(e) => setPayer({ ...payer, cpf_cnpj: e.target.value.replace(/\D/g, "") })}
                    placeholder="Apenas números"
                  />
                </div>

                <Button onClick={generate} disabled={loading || holdSecondsLeft === 0} className="w-full" style={btnStyle(t.primary_button)}>
                  {loading && <Loader2 className={`w-4 h-4 mr-2 ${spinClass}`} style={{ color: t.spinner_color || undefined }} />} Gerar pagamento
                </Button>
              </div>
            )}

            {!outcome && payment && payment.method === "PIX" && (payment.pix_qr_code || payment.pix_payload) && (
              <div className="space-y-3 text-center">
                <div className="inline-block p-3" style={{ background: t.qr_frame_background_color || undefined, border: t.qr_frame_border_color ? `1px solid ${t.qr_frame_border_color}` : undefined, borderRadius: t.qr_frame_border_radius != null ? `${t.qr_frame_border_radius}px` : undefined }}><PixQrCode payload={payment.pix_payload} qrCode={payment.pix_qr_code} /></div>
                {payment.pix_payload && (
                  <>
                    <p className="text-xs text-muted-foreground break-all max-h-20 overflow-y-auto border rounded-lg p-2" style={{ background: t.payload_background_color || undefined, color: t.payload_text_color || undefined, borderColor: t.qr_frame_border_color || undefined }}>
                      {payment.pix_payload}
                    </p>
                    <Button variant="outline" size="sm" style={btnStyle(t.copy_button)} onClick={() => { navigator.clipboard.writeText(payment.pix_payload || ""); toast({ title: "Copiado!" }); }}>
                      <Copy className="w-3 h-3 mr-1" /> Copiar código PIX
                    </Button>
                  </>
                )}
                <p className="text-xs text-muted-foreground flex items-center justify-center gap-1" style={{ color: t.waiting_color || t.modal_muted_color || undefined }}>
                  <Loader2 className={`w-3 h-3 ${spinClass}`} style={{ color: t.spinner_color || undefined }} /> Aguardando confirmação...
                </p>
              </div>
            )}

            {!outcome && payment && payment.method === "PIX" && !payment.pix_qr_code && !payment.pix_payload && payment.invoice_url && (
              <div className="space-y-3 text-center">
                <QrCode className="w-12 h-12 mx-auto text-primary" style={{ color: t.spinner_color || undefined }} />
                <p className="text-sm">Você será redirecionado para gerar o QR PIX no checkout do Zailom Pay.</p>
                <Button asChild style={btnStyle(t.primary_button)}><a href={payment.invoice_url} target="_blank" rel="noreferrer">Abrir pagamento PIX</a></Button>
                <p className="text-xs text-muted-foreground flex items-center justify-center gap-1" style={{ color: t.waiting_color || t.modal_muted_color || undefined }}>
                  <Loader2 className={`w-3 h-3 ${spinClass}`} style={{ color: t.spinner_color || undefined }} /> Aguardando confirmação...
                </p>
              </div>
            )}

            {!outcome && payment && payment.method === "PIX" && !payment.pix_qr_code && !payment.pix_payload && !payment.invoice_url && (
              <div className="space-y-3 text-center">
                <QrCode className="w-12 h-12 mx-auto text-primary" style={{ color: t.spinner_color || undefined }} />
                <p className="text-sm">Gerando o QR Code do Pix…</p>
                <p className="text-xs text-muted-foreground flex items-center justify-center gap-1" style={{ color: t.waiting_color || t.modal_muted_color || undefined }}>
                  <Loader2 className={`w-3 h-3 ${spinClass}`} style={{ color: t.spinner_color || undefined }} /> Aguardando o código para pagamento. Não feche esta tela.
                </p>
              </div>
            )}

            {!outcome && payment && payment.method === "BOLETO" && (
              <div className="space-y-3 text-center">
                <Receipt className="w-12 h-12 mx-auto text-primary" style={{ color: t.spinner_color || undefined }} />
                {(payment.bank_slip_url || payment.invoice_url) ? (
                  <>
                    <p className="text-sm">Seu boleto foi gerado.</p>
                    <Button asChild style={btnStyle(t.primary_button)}><a href={payment.bank_slip_url || payment.invoice_url} target="_blank" rel="noreferrer">Abrir boleto</a></Button>
                    <p className="text-xs text-muted-foreground">Compensação em 1-3 dias úteis.</p>
                    <p className="text-xs text-muted-foreground flex items-center justify-center gap-1" style={{ color: t.waiting_color || t.modal_muted_color || undefined }}>
                      <Loader2 className={`w-3 h-3 ${spinClass}`} style={{ color: t.spinner_color || undefined }} /> Aguardando confirmação...
                    </p>
                  </>
                ) : (
                  <p className="text-sm text-muted-foreground">Estamos aguardando os dados do boleto pelo Zailom Pay.</p>
                )}
              </div>
            )}

            {!outcome && payment && (payment.method === "CREDIT_CARD" || payment.method === "DEBIT_CARD") && (
              <div className="space-y-3 text-center">
                <CreditCard className="w-12 h-12 mx-auto text-primary" style={{ color: t.spinner_color || undefined }} />
                {payment.invoice_url ? (
                  <Button asChild style={btnStyle(t.primary_button)}><a href={payment.invoice_url} target="_blank" rel="noreferrer">Pagar com cartão</a></Button>
                ) : (
                  <p className="text-sm text-muted-foreground">Estamos aguardando a confirmação do pagamento pelo Zailom Pay.</p>
                )}
                <p className="text-xs text-muted-foreground flex items-center justify-center gap-1" style={{ color: t.waiting_color || t.modal_muted_color || undefined }}>
                  <Loader2 className={`w-3 h-3 ${spinClass}`} style={{ color: t.spinner_color || undefined }} /> Aguardando confirmação...
                </p>
              </div>
            )}
          </>
        )}

        <DialogFooter className="flex-col gap-2 sm:flex-col">
          {allowPayLater && !payment && !isPaid && (
            <Button variant="outline" onClick={onPayLater} className="w-full" style={btnStyle(t.pay_later_button)}>
              {amount === 0 ? "Resgatar brinde" : "Pagar no local"}
            </Button>
          )}
          {!bookingConfirmed && !confirmingBooking && <Button variant="ghost" onClick={onClose} style={btnStyle(t.back_button)}>Fechar</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
