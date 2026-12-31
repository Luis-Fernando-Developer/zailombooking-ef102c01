import { useState, useEffect } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/lib/supabaseClient";
import { SidebarProvider, SidebarTrigger } from "../ui/sidebar";
import { ClientSidebar } from "./ClientSidebar";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Calendar, Clock, DollarSign, RefreshCw, X, MoreVertical, User } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { ClientRescheduleDialog } from "./ClientRescheduleDialog";
import { ClientCancelDialog } from "./ClientCancelDialog";
import { ClientNotificationsBell } from "./ClientNotificationsBell";
import { Textarea } from "../ui/textarea";
import { confirmationLabel } from "@/lib/completionConfirmation";
import { useClientAreaTheme } from "@/lib/clientAreaTheme";
import { cancelBookingWithRefund, clientRefundNotice } from "@/lib/refundStatus";

interface Booking {
  id: string;
  booking_date: string;
  start_time: string;
  end_time: string;
  booking_status: string;
  notes?: string;
  service_id: string;
  combo_id?: string | null;
  total_price?: number | null;
  combo?: { name: string } | null;
  employee_id?: string;
  service: {
    name: string;
    description?: string;
    duration_minutes?: number;
    price?: number;
  };
  employee?: { name: string } | null;
  company: {
    name: string;
    slug: string;
    logo_url?: string | null;
    min_reschedule_hours?: number | null;
    allow_client_reschedule?: boolean | null;
    allow_client_cancel?: boolean | null;
  };
}

interface Company {
  id: string;
  name: string;
  slug: string;
  logo_url?: string | null;
  min_reschedule_hours?: number | null;
  allow_client_reschedule?: boolean | null;
  allow_client_cancel?: boolean | null;
}

const statusLabels: Record<string, { label: string; variant: "default" | "secondary" | "destructive" | "outline" }> = {
  pending: { label: "Pendente", variant: "outline" },
  confirmed: { label: "Confirmado", variant: "default" },
  completed: { label: "Concluído", variant: "secondary" },
  cancelled: { label: "Cancelado", variant: "destructive" },
  no_show: { label: "Não compareceu", variant: "destructive" },
};

export default function ClientLayout() {
  const parseBookingTime = (time?: string): [number, number] => {
    if (!time) return [0, 0];
    let value = time;
    // Valores ISO com offset são instantes; converter para o fuso operacional brasileiro,
    // igual ao painel empresarial. Campos TIME puros continuam sendo tratados literalmente.
    if (value.includes("T")) {
      const instant = new Date(value);
      if (!Number.isNaN(instant.getTime())) {
        const parts = new Intl.DateTimeFormat("en-GB", {
          timeZone: "America/Sao_Paulo",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        }).formatToParts(instant);
        const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0);
        const minute = Number(parts.find((part) => part.type === "minute")?.value ?? 0);
        return [hour, minute];
      }
    }
    if (value.includes("T")) value = value.split("T")[1];
    value = value.replace(/[zZ].*$/, "").replace(/[+-]\d{2}:?\d{2}$/, "");
    const [hour, minute] = value.split(":");
    return [Number(hour) || 0, Number(minute) || 0];
  };
  // Keep the same local-time interpretation for reschedule/cancel eligibility.
  const parseHM = parseBookingTime;

  const { slug } = useParams<{ slug: string }>();
  const navigate = useNavigate();
  const { toast } = useToast();
  const clientArea = useClientAreaTheme(slug);

  const [company, setCompany] = useState<Company | null>(null);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [client, setClient] = useState<any>(null);
  const [isLoading, setIsLoading] = useState(true);
  
  const [rescheduleBooking, setRescheduleBooking] = useState<Booking | null>(null);
  const [cancelBooking, setCancelBooking] = useState<Booking | null>(null);
  const [confirmations, setConfirmations] = useState<Record<string, any>>({});
  const [contestReasons, setContestReasons] = useState<Record<string, string>>({});
  const [showContest, setShowContest] = useState<Record<string, boolean>>({});
  const [confirmationBusy, setConfirmationBusy] = useState<string | null>(null);
  const [attendanceCodes, setAttendanceCodes] = useState<Record<string, any>>({});
  const [refundInfo, setRefundInfo] = useState<Record<string, any>>({});
  const [issuedCodes, setIssuedCodes] = useState<Record<string, string>>({});

  useEffect(() => {
    fetchCompany();
  }, [slug]);

  useEffect(() => {
    if (company) {
      fetchClientAndBookings();
    }
  }, [company]);

  const fetchCompany = async () => {
    try {
      const { data: companyData, error } = await supabase
        .from('companies')
        .select('id, name, slug, logo_url, min_reschedule_hours, allow_client_reschedule, allow_client_cancel')
        .eq('slug', slug)
        .single();

      if (error) throw error;
      if (!companyData) {
        navigate('/404');
        return;
      }

      setCompany(companyData);
    } catch (error) {
      console.error("Erro ao carregar empresa:", error);
      navigate('/404');
    }
  };

  const fetchClientAndBookings = async () => {
    setIsLoading(true);
    try {
      const { data: userData } = await supabase.auth.getUser();
      if (!userData?.user) {
        navigate(`/${slug}/entrar`);
        setIsLoading(false);
        return;
      }

      const { data: clientData, error: clientError } = await supabase
        .from('clients')
        .select('*')
        .eq('user_id', userData.user.id)
        .eq('company_id', company?.id)
        .single();

      if (clientError || !clientData) {
        toast({
          title: "Acesso negado",
          description: "Usuário não está cadastrado como cliente.",
          variant: "destructive",
        });
        await supabase.auth.signOut();
        navigate(`/${slug}/entrar`);
        setIsLoading(false);
        return;
      }

      setClient(clientData);

      const { data: bookingsData, error: bookingsError } = await supabase
        .from('bookings')
        .select(`
          *,
          service:services(name, description, duration_minutes, price),
          combo:service_combos(name),
          employee:employees(name),
          company:companies(name, slug, logo_url, min_reschedule_hours, allow_client_reschedule, allow_client_cancel)
        `)
        .eq('client_id', clientData.id)
        .order('booking_date', { ascending: false });

      if (bookingsError) throw bookingsError;

      setBookings(bookingsData || []);
      await supabase.rpc('completion_process_due', { p_company: company?.id });
      const { data: confRows } = await supabase
        .from('booking_completion_confirmations')
        .select('*')
        .in('booking_id', (bookingsData || []).map((b: any) => b.id));
      const map: Record<string, any> = {};
      for (const row of confRows || []) map[row.booking_id] = row;
      setConfirmations(map);
      // Só metadados da senha de atendimento (existe/quando).
      const { data: codeRows } = await supabase
        .from('booking_attendance_codes')
        .select('booking_id, company_id, issued_at, updated_at')
        .in('booking_id', (bookingsData || []).map((b: any) => b.id));
      const codeMap: Record<string, any> = {};
      for (const row of codeRows || []) codeMap[row.booking_id] = row;
      setAttendanceCodes(codeMap);
      // Protocolo do estorno: o servidor só entrega ao cliente dono
      // após 24h sem sucesso (antes disso vem null, não é só esconder).
      const { data: refundRows } = await supabase.rpc('refund_protocols_for_client');
      const refundMap: Record<string, any> = {};
      for (const row of refundRows || []) refundMap[row.booking_id] = row;
      setRefundInfo(refundMap);
    } catch (error) {
      console.error("Erro ao buscar dados do cliente/agendamentos:", error);
      toast({
        title: "Erro",
        description: "Não foi possível carregar os agendamentos.",
        variant: "destructive"
      });
    } finally {
      setIsLoading(false);
    }
  };

  const [refundBusyId, setRefundBusyId] = useState<string | null>(null);
  const handleCancelBooking = async (bookingId: string) => {
    if (refundBusyId) return;
    setRefundBusyId(bookingId);
    try {
      const result = await cancelBookingWithRefund(bookingId);
      setBookings(prev =>
        prev.map(booking =>
          booking.id === bookingId
            ? { ...booking, booking_status: 'cancelled', refund_status: result.refund_status }
            : booking
        )
      );
      setCancelBooking(null);
      if (result.refund_status) {
        setRefundInfo(prev => ({ ...prev, [bookingId]: {
          booking_id: bookingId, refund_status: result.refund_status,
          refund_requested_at: result.refund_requested_at ?? null,
          refund_protocol: result.refund_protocol ?? null,
        } }));
      }
      toast({ title: "Agendamento cancelado", description: result.refund_message });
    } catch (error: any) {
      toast({
        title: "Erro",
        description: error?.message || "Não foi possível cancelar o agendamento.",
        variant: "destructive"
      });
    } finally {
      setRefundBusyId(null);
    }
  };

  const actOnConfirmation = async (bookingId: string, action: 'confirm' | 'contest') => {
    if (confirmationBusy) return;
    const reason = (contestReasons[bookingId] || '').trim();
    if (action === 'contest' && !reason) {
      toast({ title: 'Conte o que aconteceu para contestar.', variant: 'destructive' });
      return;
    }
    setConfirmationBusy(bookingId);
    const { error } = await supabase.rpc('completion_act_by_client', {
      p_booking_id: bookingId, p_action: action,
      p_reason: action === 'contest' ? reason : null,
    });
    setConfirmationBusy(null);
    if (error) {
      toast({ title: 'Não foi possível registrar', description: error.message, variant: 'destructive' });
      return;
    }
    toast({ title: action === 'confirm' ? 'Procedimento confirmado. Obrigado!' : 'Contestação registrada' });
    fetchClientAndBookings();
  };

  // Senha de atendimento: gerar (agendamento antigo sem senha) ou
  // gerar nova se perdeu a anterior (a antiga para de valer).
  const issueAttendanceCode = async (bookingId: string, regenerate: boolean) => {
    if (confirmationBusy) return;
    setConfirmationBusy(bookingId);
    const { data, error } = await supabase.rpc('booking_attendance_code_issue', {
      p_booking_id: bookingId,
      p_regenerate: false, // senha única: nunca regenera
    });
    setConfirmationBusy(null);
    if (error || !data?.length) {
      toast({ title: 'Não foi possível gerar a senha', description: error?.message, variant: 'destructive' });
      return;
    }
    if (data[0].code) {
      setIssuedCodes(prev => ({ ...prev, [bookingId]: data[0].code }));
      toast({
        title: 'Sua senha de atendimento',
        description: regenerate
          ? 'A senha anterior parou de valer. Use a nova na chegada e na saída.'
          : 'Informe a senha na chegada e na saída.',
      });
    }
    fetchClientAndBookings();
  };

  const handleRescheduleSuccess = () => {
    setRescheduleBooking(null);
    fetchClientAndBookings();
    toast({
      title: "Agendamento reagendado",
      description: "Seu agendamento foi reagendado com sucesso."
    });
  };

  // Reagendar e cancelar são regras SEPARADAS (31/12: a antecedência
  // mínima de reagendar barrava também o cancelar, e o cliente via só
  // "Alteração não permitida" mesmo com a empresa permitindo cancelar).
  // Cancelar vale até o horário do serviço: quem decide taxa/retenção é
  // a política de cancelamento aceita, aplicada no servidor — nunca a
  // antecedência de reagendamento.
  const bookingStartMs = (booking: Booking) => {
    const [year, month, day] = booking.booking_date.split('-').map(Number);
    const [hours, minutes] = parseHM(booking.start_time);
    return new Date(year, month - 1, day, hours, minutes).getTime();
  };
  const isOpenFuture = (booking: Booking) =>
    !['completed', 'cancelled', 'no_show', 'in_progress'].includes(booking.booking_status)
    && bookingStartMs(booking) > Date.now();
  const canCancelBooking = (booking: Booking) =>
    isOpenFuture(booking) && company?.allow_client_cancel !== false;
  const canRescheduleBooking = (booking: Booking) => {
    if (!isOpenFuture(booking)) return false;
    if (company?.allow_client_reschedule === false) return false;
    const minMs = (company?.min_reschedule_hours ?? 2) * 60 * 60 * 1000;
    return bookingStartMs(booking) - Date.now() >= minMs;
  };


  const bookingTitle = (b: Booking) => (b.combo_id ? b.combo?.name : null) || b.service?.name || 'Serviço';
  const bookingDuration = (b: Booking) => {
    const [sh, sm] = parseBookingTime(b.start_time);
    const [eh, em] = parseBookingTime(b.end_time);
    const diff = (eh * 60 + em) - (sh * 60 + sm);
    return diff > 0 ? diff : (b.service?.duration_minutes || 30);
  };
  const bookingTotal = (b: Booking) => Number(b.total_price ?? b.service?.price ?? 0);

  const formatLongDate = (date: string, time: string) => {
    if (!date) return "";
    const [y, m, d] = date.split('T')[0].split('-').map(Number);
    const [hh, mi] = parseBookingTime(time);
    const months = ['janeiro','fevereiro','março','abril','maio','junho','julho','agosto','setembro','outubro','novembro','dezembro'];
    const dd = String(d).padStart(2, '0');
    return `${dd} de ${months[m - 1]} de ${y} às ${String(hh).padStart(2,'0')}:${String(mi).padStart(2,'0')}`;
  };

  return (
    <SidebarProvider className="client-area min-h-screen w-full flex" style={clientArea.style}>
      <ClientSidebar
        clientId={client?.id || "N/A"}
        clientName={client?.name || null}
        clientAvatarUrl={client?.avatar_url || null}
        currentUser={null}
        companySlug={company?.slug || ""}
        companyName={company?.name || ""}
        companyId={company?.id || ""}
        companyLogoUrl={(company as any)?.logo_url || null}
        theme={clientArea.theme}
        themeLogoUrl={clientArea.logoUrl}
      />

      <div className=" flex !flex-col flex-1 min-w-0 h-screen transition-[margin,width] duration-700 ease-[cubic-bezier(0.4,0,0.2,1)] relative overflow-hidden">
        <header className="h-20 flex items-center border-b border-primary/20 backdrop-blur-md px-6 shrink-0" style={{ backgroundColor: clientArea.theme.header_background_color }}>

          <SidebarTrigger aria-label="Abrir menu" className="mr-3 shrink-0 text-foreground hover:bg-primary/10" />
          <div className="flex flex-col min-w-0">
            <h1 className="text-xl font-bold text-gradient truncate">{clientArea.theme.texts.bookings_title}</h1>
            <p className="text-xs text-muted-foreground">Histórico e gerenciamento</p>
          </div>

          <div className="ml-auto shrink-0">
            <ClientNotificationsBell companyId={company?.id} />
          </div>
        </header>

        <main className="flex-1 min-h-0 w-full flex flex-col overflow-y-auto overflow-x-hidden bg-gradient-hero">
          <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-8 w-full space-y-8">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div>
                <h2 className="text-2xl font-bold">Resumo da sua conta</h2>
                <p className="text-muted-foreground">
                  Você possui <span className="text-primary font-bold">{bookings.length}</span>{" "}
                  agendamentos registrados.
                </p>
              </div>
              <Button
                variant="neon"
                className="w-full md:w-auto shadow-neon hover:shadow-neon-strong transition-all"
                onClick={() => navigate(`/${company?.slug}/agendar`)}
              >
                <Calendar className="w-4 h-4 mr-2" />
                Novo Agendamento
              </Button>
            </div>

            {isLoading ? (
              <div className="flex flex-col items-center justify-center py-20 space-y-4">
                <div className="w-12 h-12 border-4 border-primary border-t-transparent rounded-full animate-spin"></div>
                <p className="text-muted-foreground animate-pulse">
                  Carregando seus agendamentos...
                </p>
              </div>
            ) : bookings.length === 0 ? (
              <Card className="bg-card/40 border-primary/10 p-12 text-center">
                <div className="w-20 h-20 bg-muted/20 rounded-full flex items-center justify-center mx-auto mb-6">
                  <Calendar className="w-10 h-10 text-muted-foreground" />
                </div>
                <h3 className="text-xl font-bold mb-2">Nenhum agendamento ainda</h3>
                <p className="text-muted-foreground mb-8 max-w-sm mx-auto">
                  Parece que você ainda não realizou nenhum agendamento na {company?.name}.
                </p>
                <Button variant="neon" onClick={() => navigate(`/${company?.slug}/agendar`)}>
                  Fazer meu primeiro agendamento
                </Button>
              </Card>
            ) : (
              <div className="grid gap-6">
                {bookings.map((booking) => (
                  <Card
                    key={booking.id}
                    className="group overflow-hidden bg-card/40 border-primary/10 hover:border-primary/30 transition-all duration-300 card-glow"
                  >
                    <div className="p-6">
                      <div className="flex flex-row items-start justify-between gap-3 sm:gap-6">
                        <div className="flex min-w-0 flex-1 gap-3 sm:gap-5">
                          <div className="w-16 h-16 bg-gradient-to-br from-primary/20 to-neon-pink/20 rounded-2xl flex items-center justify-center flex-shrink-0 group-hover:scale-105 transition-transform">
                            <Calendar className="w-8 h-8 text-primary" />
                          </div>
                          <div className="min-w-0 space-y-2">
                            <div className="flex flex-wrap items-center gap-3">
                              <h3 className="font-bold text-xl group-hover:text-primary transition-colors">
                                {bookingTitle(booking)}
                              </h3>
                              <Badge
                                variant={
                                  statusLabels[booking.booking_status]?.variant || "outline"
                                }
                                className={`px-3 py-0.5 rounded-full text-[10px] font-black uppercase tracking-tighter ${
                                  booking.booking_status === "confirmed"
                                    ? "bg-green-500/10 text-green-500 border-green-500/20"
                                    : booking.booking_status === "pending"
                                      ? "bg-yellow-500/10 text-yellow-500 border-yellow-500/20"
                                      : booking.booking_status === "cancelled"
                                        ? "bg-red-500/10 text-red-500 border-red-500/20"
                                        : ""
                                }`}
                              >
                                {statusLabels[booking.booking_status]?.label ||
                                  booking.booking_status}
                              </Badge>
                              {clientRefundNotice(
                                (booking as any).refund_status,
                                refundInfo[booking.id]?.refund_requested_at ?? (booking as any).refund_requested_at,
                                refundInfo[booking.id]?.refund_protocol,
                              ) && (
                                <Badge variant="outline" className="px-3 py-0.5 rounded-full text-[10px] font-black uppercase tracking-tighter whitespace-normal text-left">
                                  {clientRefundNotice(
                                    (booking as any).refund_status,
                                    refundInfo[booking.id]?.refund_requested_at ?? (booking as any).refund_requested_at,
                                    refundInfo[booking.id]?.refund_protocol,
                                  )}
                                </Badge>
                              )}
                            </div>

                            <div className="flex max-w-full items-center gap-2 text-sm bg-background/40 px-3 py-1 rounded-lg w-fit">
                              <Calendar className="h-4 w-4 shrink-0 text-primary" />
                              <span className="min-w-0 font-medium text-foreground">
                                {formatLongDate(booking.booking_date, booking.start_time)}
                              </span>
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-y-2 gap-x-6">
                              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                                <User className="h-4 w-4 text-primary" />
                                <span className="font-medium text-foreground">
                                  {booking.employee?.name || "Profissional a definir"}
                                </span>
                              </div>
                              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                                <Clock className="h-4 w-4" />
                                {bookingDuration(booking)} min
                              </div>
                              <div className="flex items-center gap-2 text-sm font-bold text-green-500">
                                <DollarSign className="h-4 w-4" />
                                R$ {bookingTotal(booking).toFixed(2)}
                              </div>
                            </div>
                          </div>
                        </div>

                        <div className="-mr-2 -mt-2 flex shrink-0 items-start">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button type="button" aria-label="Ações do agendamento" className="p-2 hover:bg-primary/10 rounded-full transition-colors outline-none">
                                <MoreVertical className="h-5 w-5 text-muted-foreground" />
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent
                              align="end"
                              className="w-48 bg-card/95 backdrop-blur-md border-primary/20"
                            >
                              {canRescheduleBooking(booking) && (
                                <DropdownMenuItem
                                  className="cursor-pointer focus:bg-primary/10 flex items-center gap-2"
                                  onClick={() => setRescheduleBooking(booking)}
                                >
                                  <RefreshCw className="h-4 w-4 text-primary" />
                                  <span>Reagendar</span>
                                </DropdownMenuItem>
                              )}
                              {canCancelBooking(booking) && (
                                <DropdownMenuItem
                                  className="cursor-pointer focus:bg-destructive/10 text-destructive focus:text-destructive flex items-center gap-2"
                                  onClick={() => setCancelBooking(booking)}
                                >
                                  <X className="h-4 w-4" />
                                  <span>Cancelar</span>
                                </DropdownMenuItem>
                              )}
                              {!canRescheduleBooking(booking) && !canCancelBooking(booking) && (
                                <DropdownMenuItem
                                  disabled
                                  className="text-xs italic text-muted-foreground"
                                >
                                  {isOpenFuture(booking)
                                    ? "Cancelamento pelo cliente desativado pela empresa"
                                    : "Alteração não permitida"}
                                </DropdownMenuItem>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </div>


                      {['pending', 'confirmed'].includes(booking.booking_status) && (
                        <div className="mt-6 space-y-3 rounded-xl border border-primary/20 p-4">
                          <p className="text-sm font-medium">Senha de atendimento</p>
                          {(issuedCodes[booking.id] || (booking as any).attendance_code) ? (
                            <>
                              <p className="text-3xl font-bold tracking-[0.3em]">
                                {issuedCodes[booking.id] || (booking as any).attendance_code}
                              </p>
                              <p className="text-sm text-muted-foreground">
                                Informe esta senha na chegada e na saída.
                              </p>
                            </>
                          ) : attendanceCodes[booking.id] ? (
                            <>
                              <p className="text-sm text-muted-foreground">
                                Sua senha é sempre a mesma deste agendamento.
                                Toque para mostrar de novo; sem ela, a equipe
                                localiza você pelo nome ou CPF.
                              </p>
                              <Button variant="outline" className="min-h-[44px]"
                                disabled={confirmationBusy === booking.id}
                                onClick={() => issueAttendanceCode(booking.id, false)}>
                                {confirmationBusy === booking.id ? 'Buscando...' : 'Mostrar minha senha'}
                              </Button>
                            </>
                          ) : (
                            <>
                              <p className="text-sm text-muted-foreground">
                                Gere sua senha de atendimento para informar na
                                chegada e na saída.
                              </p>
                              <Button className="min-h-[44px]"
                                disabled={confirmationBusy === booking.id}
                                onClick={() => issueAttendanceCode(booking.id, false)}>
                                {confirmationBusy === booking.id ? 'Gerando...' : 'Gerar senha de atendimento'}
                              </Button>
                            </>
                          )}
                          {(booking as any).checked_in_at && (
                            <Badge variant="secondary">Chegada registrada</Badge>
                          )}
                        </div>
                      )}

                      {booking.booking_status === 'completed' && confirmations[booking.id] && (() => {
                        const conf = confirmations[booking.id];
                        const busy = confirmationBusy === booking.id;
                        return (
                          <div className="mt-6 space-y-3 rounded-xl border border-primary/20 p-4">
                            <Badge variant={conf.status === 'confirmed' ? 'default' : conf.status === 'contested' ? 'destructive' : 'secondary'}>
                              {confirmationLabel(conf)}
                            </Badge>
                            {['awaiting', 'expired_no_presence'].includes(conf.status) && (
                              <>
                                <p className="text-sm text-muted-foreground">
                                  Sua saída foi registrada e enviamos o link de
                                  confirmação por WhatsApp/e-mail. O procedimento foi
                                  realizado? Confirme aqui mesmo, ou conteste se houve problema.
                                </p>
                                <div className="flex flex-wrap gap-2">
                                  <Button className="min-h-[44px]" disabled={busy}
                                    onClick={() => actOnConfirmation(booking.id, 'confirm')}>
                                    {busy ? 'Registrando...' : 'Sim, foi realizado'}
                                  </Button>
                                  {conf.status === 'awaiting' && (
                                    <Button variant="outline" className="min-h-[44px]" disabled={busy}
                                      onClick={() => setShowContest(prev => ({ ...prev, [booking.id]: true }))}>
                                      Não foi realizado / houve problema
                                    </Button>
                                  )}
                                </div>
                                {showContest[booking.id] && (
                                  <div className="space-y-2">
                                    <Textarea aria-label="Motivo da contestação"
                                      placeholder="Conte o que aconteceu"
                                      value={contestReasons[booking.id] || ''}
                                      onChange={(e) => setContestReasons(prev => ({ ...prev, [booking.id]: e.target.value }))} />
                                    <Button variant="destructive" className="min-h-[44px]" disabled={busy}
                                      onClick={() => actOnConfirmation(booking.id, 'contest')}>
                                      Enviar contestação
                                    </Button>
                                  </div>
                                )}
                              </>
                            )}
                            {conf.status === 'contested' && (
                              <p className="text-sm text-muted-foreground">
                                Motivo: {conf.contest_reason}. A empresa vai analisar.
                              </p>
                            )}
                          </div>
                        );
                      })()}

                      {booking.notes && (
                        <div className="mt-6 p-4 bg-muted/10 border-l-2 border-primary/40 rounded-r-xl text-sm italic text-muted-foreground">
                          <span className="font-bold text-primary not-italic mr-2">
                            Observação:
                          </span>
                          {booking.notes}
                        </div>
                      )}
                    </div>
                  </Card>
                ))}
              </div>
            )}
          </div>
        </main>
      </div>

      {rescheduleBooking && company && (
        <ClientRescheduleDialog
          booking={rescheduleBooking}
          companyId={company.id}
          open={!!rescheduleBooking}
          onOpenChange={(open) => !open && setRescheduleBooking(null)}
          onSuccess={handleRescheduleSuccess}
        />
      )}

      {cancelBooking && (
        <ClientCancelDialog
          booking={cancelBooking}
          open={!!cancelBooking}
          onOpenChange={(open) => !open && setCancelBooking(null)}
          onSuccess={() => {
            setCancelBooking(null);
            fetchClientAndBookings();
          }}
        />
      )}

    </SidebarProvider>
  );
}
