import { useState, useEffect } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { BusinessLayout } from "@/components/business/BusinessLayout";
import { AddBookingDialog } from "@/components/business/AddBookingDialog";
import { printAttendanceTicket } from "@/lib/attendanceTicket";
import { 
  Calendar, 
  Clock, 
  User, 
  Phone, 
  Mail,
  Filter,
  Plus,
  Check,
  X,
  AlertCircle,
  MoreVertical,
  CalendarClock,
  UserCog,
  Printer
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { ReallocateDialog } from "@/components/business/ReallocateDialog";
import { usePermissions } from "@/hooks/use-permissions";
import {
  confirmationLabel,
  paymentAttendanceLabel,
  attendanceCodeResultMessage,
  isAttendanceCode,
  normalizeAttendanceCode,
  showCheckoutPassword,
} from "@/lib/completionConfirmation";
import { EmployeeServicePointPicker } from "@/components/business/EmployeeServicePointPicker";
import { IntervalConflictAlerts } from "@/components/business/IntervalConflictAlerts";
import { AbsenceRiskAlerts } from "@/components/business/AbsenceRiskAlerts";
import { bookingStatusErrorMessage } from "@/lib/bookingStatusError";
import { LOCAL_PAYMENT_METHODS, canConfirmLocalPayment, localPaymentBadge, localPaymentDestinationLabel, localPaymentMethodLabel } from "@/lib/localPayment";
import { cancelBookingWithRefund, retryBookingRefund, confirmManualRefundReturned, refundLabel } from "@/lib/refundStatus";


const statusConfig = {
  pending: { label: "Pendente", color: "bg-yellow-500", variant: "secondary" as const },
  confirmed: { label: "Confirmado", color: "bg-green-500", variant: "default" as const },
  cancelled: { label: "Cancelado", color: "bg-red-500", variant: "destructive" as const },
  completed: { label: "Realizado", color: "bg-blue-500", variant: "default" as const },
  no_show: { label: "Não compareceu", color: "bg-gray-500", variant: "secondary" as const }
};

const paymentConfig = {
  pending: { label: "Pendente", color: "bg-yellow-500" },
  confirmed: { label: "Pago", color: "bg-green-500" },
  cancelled: { label: "Cancelado", color: "bg-red-500" },
  free: { label: "Isento", color: "bg-blue-500" }
};

const FINAL_LOCKED_STATUSES = new Set(["cancelled", "completed"]);

function isFinalLockedStatus(status?: string) {
  return FINAL_LOCKED_STATUSES.has(String(status ?? "").toLowerCase());
}

function canOnlyReschedule(status?: string) {
  return String(status ?? "").toLowerCase() === "no_show";
}

interface Company {
  id: string;
  name: string;
  slug: string;
}

export default function BusinessBookings() {
  const { slug } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const focusBookingId = searchParams.get("bookingId");
  const [company, setCompany] = useState<any>(null);
  const [employee, setEmployee] = useState<any>(null);
  const [currentUser, setCurrentUser] = useState<any>(null);
  const [bookings, setBookings] = useState<any[]>([]);
  const [filteredBookings, setFilteredBookings] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState({
    status: "",
    payment: "",
    date: "",
    search: ""
  });
  const [reallocateBooking, setReallocateBooking] = useState<any>(null);
  const [confirmations, setConfirmations] = useState<Record<string, any>>({});
  const [attendanceCodes, setAttendanceCodes] = useState<Record<string, any>>({});
  const [refundProtocols, setRefundProtocols] = useState<Record<string, any>>({});
  const [protocolSearchIds, setProtocolSearchIds] = useState<string[] | null>(null);
  const [issuedCodes, setIssuedCodes] = useState<Record<string, string>>({});
  const [attendanceSearch, setAttendanceSearch] = useState("");
  const [attendanceResults, setAttendanceResults] = useState<any[] | null>(null);
  const [attendanceSearchBusy, setAttendanceSearchBusy] = useState(false);
  const [codeInputs, setCodeInputs] = useState<Record<string, string>>({});
  const [reasonInputs, setReasonInputs] = useState<Record<string, string>>({});
  const [confirmationBusy, setConfirmationBusy] = useState<string | null>(null);
  const [statusBusyId, setStatusBusyId] = useState<string | null>(null);
  const [localPayBusyId, setLocalPayBusyId] = useState<string | null>(null);
  const [localPayMethods, setLocalPayMethods] = useState<Record<string, string>>({});
  const [autoHours, setAutoHours] = useState<string>("48");
  const [reallocateMode, setReallocateMode] = useState<"swap" | "reschedule" | "cancel">("swap");
  const { toast } = useToast();
  const { hasPermission, loading: permissionsLoading } = usePermissions(company?.id, currentUser);

  useEffect(() => {
    fetchData();
    console.log('Slug:', slug);
  }, [slug]);

  useEffect(() => {
    applyFilters();
  }, [bookings, filters, focusBookingId, refundProtocols, protocolSearchIds]);

  // Estorno pode confirmar segundos depois da resposta do cancelamento
  // (webhook do Pay). Enquanto houver pendente, recarrega sozinho para a
  // tela não ficar presa em "em processamento" com o dinheiro já devolvido.
  useEffect(() => {
    if (!company?.id) return;
    if (!bookings.some((b: any) => ['requested', 'processing'].includes(b.refund_status))) return;
    const t = setInterval(() => { fetchBookings(company.id); }, 4000);
    return () => clearInterval(t);
  }, [bookings, company?.id]);

  // Busca por protocolo de estorno (EST-...) no servidor, só do tenant.
  useEffect(() => {
    const q = filters.search.trim().toUpperCase();
    if (!company?.id || !q.startsWith('EST')) { setProtocolSearchIds(null); return; }
    let alive = true;
    const t = setTimeout(async () => {
      const { data } = await supabase.rpc('refund_protocols_for_company', {
        p_company_id: company.id, p_search: q,
      });
      if (alive) setProtocolSearchIds((data || []).map((r: any) => r.booking_id));
    }, 300);
    return () => { alive = false; clearTimeout(t); };
  }, [filters.search, company?.id]);

  async function fetchData() {
    console.log('fetchData chamado');
    try {
      // Buscar dados da empresa
      const { data: companyData, error: companyError } = await supabase
        .from('companies')
        .select('*')
        .eq('slug', slug)
        .maybeSingle();

      if (companyError) {
        console.error('Error fetching company:', companyError);
        toast({
          title: "Erro",
          description: "Não foi possível carregar os dados da empresa.",
          variant: "destructive",
        });
        return;
      }

      if (!companyData) {
        console.error('Company not found for slug:', slug);
        toast({
          title: "Empresa não encontrada",
          description: "A empresa especificada não foi encontrada.",
          variant: "destructive",
        });
        return;
      }

      setCompany(companyData);

      // Buscar dados do funcionário
      const { data: { user }, error: userError } = await supabase.auth.getUser();
      
      if (userError) {
        console.error('Error fetching user:', userError);
        toast({
          title: "Erro de autenticação",
          description: "Não foi possível verificar o usuário logado.",
          variant: "destructive",
        });
        return;
      }

      if (user) {
        setCurrentUser(user);
        
        // O vínculo de colaborador é apenas informativo para a UI.
        // A autorização deve vir da RPC de permissões, evitando bloqueios
        // causados por RLS na consulta direta à tabela employees.
        const { data: employeeData } = await supabase
          .from('employees')
          .select('*, company:companies(*)')
          .eq('user_id', user.id)
          .eq('company_id', companyData.id)
          .maybeSingle();

        setEmployee(employeeData);

        const isCompanyOwner = !!user.email &&
          String(companyData.owner_email ?? '').toLowerCase() === user.email.toLowerCase();

        const { data: permissionData, error: permissionError } = await supabase.rpc(
          'get_my_company_permissions',
          { p_company_id: companyData.id }
        );

        if (permissionError) {
          console.error('Error checking booking permissions:', permissionError);
          toast({
            title: "Erro ao verificar permissões",
            description: "Não foi possível validar seu acesso aos agendamentos.",
            variant: "destructive",
          });
          return;
        }

        const permissionResult = permissionData as {
          success?: boolean;
          role?: string;
          permissions?: string[];
        } | null;

        const canViewBookings =
          isCompanyOwner ||
          permissionResult?.role === 'owner' ||
          permissionResult?.role === 'admin' ||
          (permissionResult?.success === true &&
            (permissionResult.permissions ?? []).includes('bookings.view'));

        if (canViewBookings) {
          await fetchBookings(companyData.id);
        }
      }
    } catch (error) {
      console.error('Error fetching data:', error);
      toast({
        title: "Erro inesperado",
        description: "Ocorreu um erro inesperado. Tente novamente.",
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  };

  const fetchBookings = async (companyId: string) => {
    try {
      const { data: bookingsData, error } = await supabase
        .from('bookings')
        .select(`
          *,
          client:clients(*),
          service:services(*),
          combo:service_combos(*),
          employee:employees(*)
        `)
        .eq('company_id', companyId)
        .order('created_at', { ascending: false });

      if (error) {
        console.error('Error fetching bookings:', error);
        return;
      }

      console.log('bookingsData fetched:', bookingsData);
      setBookings(bookingsData || []);
      // Prazo vencido confirma automaticamente antes de mostrar.
      await supabase.rpc('completion_process_due', { p_company: companyId });
      const [{ data: confRows }, { data: settingsRow }, { data: codeRows }] = await Promise.all([
        supabase.from('booking_completion_confirmations')
          .select('*').eq('company_id', companyId),
        supabase.from('company_completion_confirmation_settings')
          .select('auto_confirm_hours').eq('company_id', companyId).maybeSingle(),
        // Só metadados da senha (existe/quando); o hash não é exposto.
        supabase.from('booking_attendance_codes')
          .select('booking_id, company_id, issued_at, updated_at')
          .eq('company_id', companyId),
      ]);
      const map: Record<string, any> = {};
      for (const row of confRows || []) map[row.booking_id] = row;
      setConfirmations(map);
      const codeMap: Record<string, any> = {};
      for (const row of codeRows || []) codeMap[row.booking_id] = row;
      setAttendanceCodes(codeMap);
      // Protocolo de estorno da empresa (desde o início), escopado ao
      // tenant e à permissão no servidor.
      const { data: refundRows } = await supabase.rpc('refund_protocols_for_company', {
        p_company_id: companyId, p_search: null,
      });
      const refundMap: Record<string, any> = {};
      for (const row of refundRows || []) refundMap[row.booking_id] = row;
      setRefundProtocols(refundMap);
      if (settingsRow?.auto_confirm_hours) setAutoHours(String(settingsRow.auto_confirm_hours));
    } catch (err) {
      console.error('Unexpected error fetching bookings:', err);
    }
  };

  const applyFilters = () => {
    let filtered = [...bookings];

    if (filters.status && filters.status !== 'all') {
      filtered = filtered.filter(booking => booking.booking_status === filters.status);
    }

    if (filters.payment && filters.payment !== 'all') {
      filtered = filtered.filter(booking => booking.payment_status === filters.payment);
    }

    if (filters.date) {
      filtered = filtered.filter(booking => booking.booking_date === filters.date);
    }

    if (filters.search) {
      const searchLower = filters.search.toLowerCase();
      const searchDigits = filters.search.replace(/\D/g, '');
      filtered = filtered.filter(booking =>
        booking.client?.name?.toLowerCase().includes(searchLower) ||
        (searchDigits.length >= 3 &&
          String(booking.client?.cpf ?? '').replace(/\D/g, '').includes(searchDigits)) ||
        booking.service?.name?.toLowerCase().includes(searchLower) ||
        booking.combo?.name?.toLowerCase().includes(searchLower) ||
        booking.employee?.name?.toLowerCase().includes(searchLower) ||
        String(refundProtocols[booking.id]?.refund_protocol ?? '').toLowerCase().includes(searchLower) ||
        (protocolSearchIds?.includes(booking.id) ?? false)
      );
    }
    if (focusBookingId) {
      filtered = filtered.filter((booking) => booking.id === focusBookingId);
    }
    setFilteredBookings(filtered);
  };

  const clearBookingFocus = () => {
    const next = new URLSearchParams(searchParams);
    next.delete("bookingId");
    setSearchParams(next, { replace: true });
  };

  const updateBookingStatus = async (bookingId: string, status: 'pending' | 'confirmed' | 'cancelled' | 'completed' | 'no_show', kind?: string) => {
    if (statusBusyId) return;
    const current = bookings.find((booking) => booking.id === bookingId);
    if (!current) return;

    if (isFinalLockedStatus(current.booking_status)) {
      toast({
        title: "Agendamento bloqueado",
        description: "Agendamentos cancelados ou concluídos são imutáveis.",
        variant: "destructive",
      });
      return;
    }

    if (canOnlyReschedule(current.booking_status)) {
      toast({
        title: "Apenas reagendamento permitido",
        description: "Agendamentos marcados como não compareceu só podem ser reagendados.",
        variant: "destructive",
      });
      return;
    }

    setStatusBusyId(bookingId);
    try {
      let error: any = null;

      if (
        status === 'confirmed' &&
        current.booking_status === 'pending' &&
        current.payment_method === 'local'
      ) {
        const { error: confirmError } = await supabase.rpc('confirm_local_booking', {
          p_booking_id: bookingId,
        });
        error = confirmError;
      } else if (status === 'cancelled' || status === 'no_show') {
        // Cancelar passa pelo servidor: pago online gera estorno
        // automático no Zailom Pay; pago no local vira devolução manual.
        try {
          const result = await cancelBookingWithRefund(bookingId, kind === 'no_show' ? 'Cliente não compareceu' : kind === 'company_not_performed' ? 'Não realizado pela empresa' : kind === 'client_desisted' ? 'Cliente compareceu e desistiu' : kind === 'emergency_waived' ? 'Taxa liberada pela empresa' : 'Cancelado pela empresa', kind ?? 'company_cancel');
          setBookings(prev => prev.map(b => b.id === bookingId
            ? { ...b, booking_status: result.booking_status, refund_status: result.refund_status, cancellation_kind: result.cancellation_kind, cancellation_retained_amount: result.retained_amount, cancellation_refund_amount: result.refund_amount } : b));
          toast({ title: status === 'no_show' ? 'Falta registrada' : 'Agendamento cancelado', description: `${result.decision_reason ?? ''} ${result.refund_message}`.trim() });
          if (company?.id) await fetchBookings(company.id);
        } catch (cancelError: any) {
          toast({ title: 'Não foi possível cancelar', description: cancelError?.message || 'Tente novamente.', variant: 'destructive' });
        } finally {
          setStatusBusyId(null);
        }
        return;
      } else if (status === 'completed') {
        // Realizado só pela RPC do servidor: ela confere quem pode,
        // não registra saída por conta própria e não comprova a
        // comissão — cliente que foi embora sem passar na recepção
        // continua aguardando comprovação (senha/link/gestor/prazo
        // com chegada). Update direto na tabela é recusado no banco.
        const { error: doneError } = await supabase.rpc('booking_mark_completed', {
          p_booking_id: bookingId,
        });
        error = doneError;
      } else {
        const result = await supabase
          .from('bookings')
          .update({ booking_status: status })
          .eq('id', bookingId)
          .select('id');

        error = result.error;
        // RLS sem permissao nao gera erro: so nao atualiza linha nenhuma.
        // Sem esta conferencia a tela dizia sucesso sem mudar nada.
        if (!error && (!result.data || result.data.length === 0)) {
          error = { code: '42501', message: 'permission denied' };
        }
      }

      if (error) throw error;

      setBookings(prev => prev.map(b => b.id === bookingId ? { ...b, booking_status: status } : b));

      // Notificação WhatsApp (best-effort) conforme novo status
      const eventMap: Record<string, string> = {
        confirmed: 'booking_confirmed',
        cancelled: 'booking_cancelled',
        completed: 'booking_completed',
        no_show: 'booking_no_show',
        pending: 'booking_pending',
      };
      const eventKey = eventMap[status];
      if (eventKey) {
        supabase.functions
          .invoke('notify-booking-event', {
            body: { booking_id: bookingId, event_key: eventKey },
          })
          .catch((err) => console.warn('[notify-booking-event] status failed:', err));
      }

      toast({
        title: status === 'completed' ? "Realizado, aguardando comprovação" : "Status atualizado",
        description: status === 'completed'
          ? "Marcar realizado não comprova nada sozinho: a comissão só nasce com a saída confirmada pela senha do cliente, confirmação dele por link/área, do gestor ou do prazo automático com chegada registrada."
          : "O status do agendamento foi atualizado com sucesso.",
      });
      if (company?.id) await fetchBookings(company.id);
      
      // Opcional: recarregar do banco apenas para confirmar
      // if (company?.id) await fetchBookings(company.id);
    } catch (error) {
      console.error('Error updating booking:', error);
      // Reverter estado local em caso de erro
      if (company?.id) await fetchBookings(company.id);
      
      toast({
        title: "Não foi possível atualizar",
        description: bookingStatusErrorMessage(error),
        variant: "destructive",
      });
    } finally {
      setStatusBusyId(null);
    }
  };

  const handleRefundAction = async (booking: any, action: 'retry' | 'manual') => {
    if (statusBusyId) return;
    setStatusBusyId(booking.id);
    try {
      const result = action === 'retry'
        ? await retryBookingRefund(booking.id)
        : await confirmManualRefundReturned(booking.id);
      setBookings(prev => prev.map(b => b.id === booking.id ? { ...b, refund_status: result.refund_status } : b));
      toast({ title: refundLabel(result.refund_status) || 'Estorno', description: result.refund_message });
      if (company?.id) await fetchBookings(company.id);
    } catch (e: any) {
      toast({ title: 'Não foi possível', description: e?.message || 'Tente novamente.', variant: 'destructive' });
    } finally {
      setStatusBusyId(null);
    }
  };

  const confirmLocalPayment = async (booking: any) => {
    if (localPayBusyId) return;
    const method = localPayMethods[booking.id] || 'cash';
    setLocalPayBusyId(booking.id);
    try {
      const { data, error } = await supabase.rpc('booking_confirm_local_payment', {
        p_booking_id: booking.id,
        p_method: method,
      });
      if (error) throw error;
      toast({
        title: data === 'already_paid' ? 'Já estava pago' : 'Recebimento confirmado',
        description: `Pago no local · ${localPaymentMethodLabel(method)}. Entrou no ${localPaymentDestinationLabel(method)}.`,
      });
      if (company?.id) await fetchBookings(company.id);
    } catch (error: any) {
      toast({
        title: 'Não foi possível confirmar o recebimento',
        description: error?.message || 'Tente de novo.',
        variant: 'destructive',
      });
    } finally {
      setLocalPayBusyId(null);
    }
  };

  // Link de confirmacao: enviado automaticamente apos a saida
  // registrada (WhatsApp + e-mail + area do cliente). Este botao
  // e so o reenvio manual pela equipe; o link e o mesmo.
  const sendConfirmationLink = async (bookingId: string, force = false) => {
    const { data, error } = await supabase.functions.invoke('notify-booking-event', {
      body: { booking_id: bookingId, event_key: 'booking_completion_confirmation', force },
    });
    if (error) return { ok: false as const, error };
    return { ok: true as const, data };
  };

  const resendConfirmationLink = async (bookingId: string) => {
    if (confirmationBusy) return;
    setConfirmationBusy(bookingId);
    const result = await sendConfirmationLink(bookingId, true);
    setConfirmationBusy(null);
    if (!result.ok) {
      toast({ title: "Não foi possível reenviar o link", description: result.error?.message, variant: "destructive" });
      return;
    }
    const sent = [result.data?.whatsapp?.ok && 'WhatsApp', result.data?.email?.ok && 'e-mail']
      .filter(Boolean).join(' e ');
    toast({
      title: sent ? `Link reenviado por ${sent}` : "Link disponível na área do cliente",
      description: sent
        ? "O cliente clica no link e confirma; também pode confirmar na área dele."
        : "WhatsApp/e-mail não saíram agora; o cliente ainda confirma na área dele.",
    });
    await refreshAfterAttendance();
  };

  const issueAttendanceCode = async (bookingId: string, regenerate = false) => {
    if (confirmationBusy) return;
    setConfirmationBusy(bookingId);
    const { data, error } = await supabase.rpc('booking_attendance_code_issue', {
      p_booking_id: bookingId,
      p_regenerate: false, // senha única: nunca regenera
    });
    setConfirmationBusy(null);
    if (error || !data?.length) {
      toast({ title: "Não foi possível gerar a senha", description: error?.message, variant: "destructive" });
      return;
    }
    if (data[0].code) {
      setIssuedCodes(prev => ({ ...prev, [bookingId]: data[0].code }));
      toast({
        title: "Senha de atendimento",
description: "É sempre a mesma senha deste agendamento: vale na chegada e na saída.",
      });
    } else {
      toast({
        title: "Este agendamento já tem senha",
        description: "Ela é a mesma desde o agendamento e aparece no painel do cliente.",
      });
    }
    await refreshAfterAttendance();
  };


  // Senha no papel (térmica): cliente sem internet / walk-in.
  // Na busca da recepção (nome/CPF/senha) e no cartão, a senha
  // atual vem junto e imprime a MESMA que o cliente recebeu.
  // Só gera nova se ela não estiver disponível nesta tela —
  // avisado antes, nunca surpresa.
  const printAttendance = async (
    bookingId: string,
    meta: { clientName: string; serviceName?: string | null; employeeName?: string | null; dateLabel?: string | null; timeLabel?: string | null },
    hasCode: boolean,
    existingCode?: string | null,
  ) => {
    if (confirmationBusy) return;
    let code = issuedCodes[bookingId] || existingCode || undefined;
    if (!code) {
      // Senha única: imprimir busca a MESMA senha, nunca gera outra.
      setConfirmationBusy(bookingId);
      const { data, error } = await supabase.rpc('booking_attendance_code_issue', {
        p_booking_id: bookingId, p_regenerate: false,
      });
      setConfirmationBusy(null);
      if (error || !data?.[0]?.code) {
        toast({ title: "Não foi possível buscar a senha para imprimir", description: error?.message, variant: "destructive" });
        return;
      }
      code = data[0].code;
      setIssuedCodes(prev => ({ ...prev, [bookingId]: code }));
    }
    printAttendanceTicket({ companyName: company?.name ?? "Atendimento", code, ...meta });
    await refreshAfterAttendance();
  };

  // Retornos de senha das RPCs (wrong_code etc.) não são erro de
  // transporte: mostram a orientação e mantêm a tela como está.
  const codeResultFailed = (result: unknown): boolean => {
    const message = attendanceCodeResultMessage(String(result ?? ""));
    if (!message) return false;
    toast({ title: "Senha não confirmada", description: message, variant: "destructive" });
    return true;
  };

  const refreshAfterAttendance = async () => {
    if (company?.id) await fetchBookings(company.id);
    if (attendanceResults !== null && attendanceSearch.trim()) {
      await runAttendanceSearch(attendanceSearch, true);
    }
  };

  const confirmCheckout = async (bookingId: string, withCode: boolean) => {
    if (confirmationBusy) return;
    const code = normalizeAttendanceCode(codeInputs[bookingId]);
    if (withCode && code.length !== 6) {
      toast({ title: "Digite a senha de 6 dígitos informada pelo cliente", variant: "destructive" });
      return;
    }
    setConfirmationBusy(bookingId);
    const { data, error } = await supabase.rpc('booking_confirm_checkout', {
      p_booking_id: bookingId,
      p_code: withCode ? code : null,
    });
    setConfirmationBusy(null);
    if (error) {
      toast({ title: "Não foi possível confirmar a saída", description: error.message, variant: "destructive" });
      return;
    }
    if (codeResultFailed(data)) return;
    if (data === 'confirmed') {
      toast({
        title: "Saída confirmada com a senha do cliente",
        description: "Presença e saída comprovadas: a comissão foi liberada.",
      });
    } else {
      // Saida registrada sem senha: link de confirmacao vai
      // automaticamente ao cliente (WhatsApp + e-mail) e fica na
      // area dele. Falha de canal nao desfaz a saida.
      const link = await sendConfirmationLink(bookingId);
      const sent = link.ok
        ? [link.data?.whatsapp?.ok && 'WhatsApp', link.data?.email?.ok && 'e-mail']
            .filter(Boolean).join(' e ')
        : '';
      toast({
        title: "Saída registrada, aguardando confirmação do cliente",
        description: sent
          ? `Link de confirmação enviado por ${sent}; o cliente clica e confirma, ou confirma na área dele.`
          : "O cliente confirma na área dele; se precisar, reenvie o link no cartão do agendamento.",
      });
    }
    await refreshAfterAttendance();
  };

  const managerDecide = async (bookingId: string, approve: boolean) => {
    if (confirmationBusy) return;
    const reason = (reasonInputs[bookingId] || '').trim();
    if (!reason) {
      toast({ title: "Registre o motivo da decisão", variant: "destructive" });
      return;
    }
    setConfirmationBusy(bookingId);
    const { error } = await supabase.rpc('completion_manager_decide', {
      p_booking_id: bookingId, p_approve: approve, p_reason: reason,
    });
    setConfirmationBusy(null);
    if (error) {
      toast({ title: "Não foi possível decidir", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: approve ? "Confirmado pelo gestor" : "Comprovação recusada" });
    if (company?.id) await fetchBookings(company.id);
  };

  const registerCheckin = async (bookingId: string, withCode = false) => {
    if (confirmationBusy) return;
    const code = normalizeAttendanceCode(codeInputs[bookingId]);
    if (withCode && code.length !== 6) {
      toast({ title: "Digite a senha de 6 dígitos informada pelo cliente", variant: "destructive" });
      return;
    }
    setConfirmationBusy(bookingId);
    const { data, error } = await supabase.rpc('booking_register_checkin', {
      p_booking_id: bookingId,
      p_code: withCode ? code : null,
    });
    setConfirmationBusy(null);
    if (error) {
      toast({ title: "Não foi possível registrar a chegada", description: error.message, variant: "destructive" });
      return;
    }
    if (codeResultFailed(data)) return;
    toast({ title: "Cliente compareceu: chegada registrada" });
    supabase.functions.invoke('notify-booking-event', {
      body: { booking_id: bookingId, event_key: 'booking_client_arrived' },
    }).catch((err) => console.warn('[notify-booking-event] arrived failed:', err));
    await refreshAfterAttendance();
  };

  const runAttendanceSearch = async (query: string, silent = false) => {
    if (!company?.id || attendanceSearchBusy) return;
    if (query.trim().length < 2) {
      toast({ title: "Digite a senha, o CPF ou o nome do cliente", variant: "destructive" });
      return;
    }
    setAttendanceSearchBusy(true);
    const { data, error } = await supabase.rpc('booking_attendance_search', {
      p_company: company.id,
      p_query: query.trim(),
    });
    setAttendanceSearchBusy(false);
    if (error) {
      if (!silent) {
        toast({ title: "Não foi possível buscar", description: error.message, variant: "destructive" });
      }
      return;
    }
    setAttendanceResults(data || []);
    // Buscou pela senha: já deixa a senha preenchida nos resultados
    // para marcar compareceu / confirmar saída sem redigitar.
    if (isAttendanceCode(query)) {
      const code = normalizeAttendanceCode(query);
      setCodeInputs(prev => {
        const next = { ...prev };
        for (const row of data || []) next[row.booking_id] = code;
        return next;
      });
    }
  };

  const managerNoShow = async (bookingId: string) => {
    if (confirmationBusy) return;
    const reason = (reasonInputs[bookingId] || '').trim();
    if (!reason) {
      toast({ title: "Registre o motivo da falta", variant: "destructive" });
      return;
    }
    setConfirmationBusy(bookingId);
    const { error } = await supabase.rpc('completion_manager_no_show', {
      p_booking_id: bookingId, p_reason: reason,
    });
    setConfirmationBusy(null);
    if (error) {
      toast({ title: "Não foi possível marcar a falta", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: "Falta do cliente registrada", description: "Encerrado sem comissão." });
    if (company?.id) await fetchBookings(company.id);
  };

  const saveAutoHours = async () => {
    if (!company?.id || confirmationBusy) return;
    const hours = Number(autoHours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
      toast({ title: "Prazo inválido", description: "Use de 1 a 720 horas.", variant: "destructive" });
      return;
    }
    setConfirmationBusy('settings');
    const { error } = await supabase
      .from('company_completion_confirmation_settings')
      .upsert({ company_id: company.id, auto_confirm_hours: hours, updated_at: new Date().toISOString() });
    setConfirmationBusy(null);
    if (error) {
      toast({ title: "Não foi possível salvar o prazo", description: error.message, variant: "destructive" });
      return;
    }
    toast({ title: "Prazo de confirmação automática salvo", description: `Sem resposta do cliente, confirma em ${hours}h.` });
  };

  const formatDate = (date: string) => {
    // Criar data tratando a string como local, não UTC, para evitar problemas de timezone
    const [year, month, day] = date.split('-').map(Number);
    const localDate = new Date(year, month - 1, day);
    
    return localDate.toLocaleDateString('pt-BR', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });
  };

  const formatTime = (time: string) => {
    if (!time) return "";
    // Campo TIME (booking_time) ou string "HH:mm[:ss]" — sem fuso, uso literal.
    if (!time.includes('T')) return time.slice(0, 5);
    // timestamptz retornado pelo PostgREST — formatar sempre em America/Sao_Paulo
    // para não depender da timezone da sessão do banco.
    const d = new Date(time);
    if (isNaN(d.getTime())) return time.slice(11, 16);
    return new Intl.DateTimeFormat('pt-BR', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'America/Sao_Paulo',
    }).format(d);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-center">
          <div className="w-16 h-16 border-4 border-primary border-t-transparent rounded-full animate-spin mx-auto mb-4"></div>
          <p className="text-muted-foreground">Carregando agendamentos...</p>
        </div>
      </div>
    );
  }

  if (!company) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-center">
          <h2 className="text-2xl font-bold text-gradient mb-4">Empresa não encontrada</h2>
          <p className="text-muted-foreground">A empresa especificada não foi encontrada ou não existe.</p>
        </div>
      </div>
    );
  }

  const isCompanyOwner = !!currentUser?.email && String(company.owner_email ?? '').toLowerCase() === currentUser.email.toLowerCase();

  if (permissionsLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-center">
          <div className="w-16 h-16 border-4 border-primary border-t-transparent rounded-full animate-spin mx-auto mb-4"></div>
          <p className="text-muted-foreground">Verificando permissões...</p>
        </div>
      </div>
    );
  }

  if (!isCompanyOwner && !hasPermission('bookings.view')) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-center">
          <h2 className="text-2xl font-bold text-gradient mb-4">Acesso Negado</h2>
          <p className="text-muted-foreground">Você não tem permissão para acessar os agendamentos desta empresa.</p>
          <p className="text-sm text-muted-foreground mt-2">Faça login com uma conta autorizada.</p>
        </div>
      </div>
    );
  }

  // A UI segue as mesmas permissões usadas pelo RLS.
  // Ter acesso à tela (bookings.view) não concede ações de gerenciamento.
  const canCreateBooking =
    hasPermission('bookings.create') || hasPermission('bookings.manage_all');

  const canManageAllBookings =
    hasPermission('bookings.edit') ||
    hasPermission('bookings.cancel') ||
    hasPermission('bookings.manage_all');

  const canManageOwnBookings = hasPermission('bookings.manage_own');

  const canActOnBooking = (booking: any) =>
    canManageAllBookings ||
    (canManageOwnBookings && booking.employee_id === employee?.id);

  const canEditBooking = (booking: any) =>
    hasPermission('bookings.edit') ||
    hasPermission('bookings.manage_all') ||
    (canManageOwnBookings && booking.employee_id === employee?.id);

  const canCancelBooking = (booking: any) =>
    hasPermission('bookings.cancel') ||
    hasPermission('bookings.manage_all');

  return (
    <BusinessLayout 
      companySlug={company.slug} 
      companyName={company.name}
      companyId={company.id}
      userRole={employee.role}
      currentUser={currentUser}
    >
      <div className="p-4 sm:px-10 space-y-6 justify-center flex flex-col items-center w-full">
        {/* Header */}
        <div className="flex flex-col space-y-2 justify-between lg:flex-row lg:items-center w-full">
          <div className="flex flex-col mb-1  w-full">
            <h1 className="text-3xl font-bold text-gradient mb-1">Agendamentos</h1>
            <p className="text-muted-foreground">
              Gerencie todos os agendamentos do estabelecimento
            </p>
          </div>
          {canCreateBooking && !permissionsLoading && (
            <AddBookingDialog
              companyId={company.id}
              companySlug={company.slug}
              companyName={company.name}
              onBookingAdded={() => fetchBookings(company.id)}
            />
          )}
        </div>

        {focusBookingId && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-md border border-primary/30 bg-primary/5 px-4 py-2 w-full">
            <p className="text-sm text-muted-foreground">
              Mostrando apenas o agendamento selecionado na notificação.
            </p>
            <Button size="sm" variant="outline" onClick={clearBookingFocus} className="w-full sm:w-auto">
              Ver todos
            </Button>
          </div>
        )}

        {/* Filters */}
        <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20 w-full">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Filter className="w-5 h-5" />
              Filtros
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="w-full flex flex-col sm:grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
              <Input
                placeholder="Buscar cliente, serviço ou protocolo de estorno (EST-...)"
                value={filters.search}
                onChange={(e) => setFilters(prev => ({ ...prev, search: e.target.value }))}
                className="bg-background/50 w-full"
              />
              
              <Select value={filters.status} onValueChange={(value) => setFilters(prev => ({ ...prev, status: value }))}>
                <SelectTrigger className="w-full flex bg-background/50">
                  <SelectValue placeholder="Status do agendamento" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Todos os status</SelectItem>
                  <SelectItem value="pending">Pendente</SelectItem>
                  <SelectItem value="confirmed">Confirmado</SelectItem>
                  <SelectItem value="cancelled">Cancelado</SelectItem>
                  <SelectItem value="completed">Realizado</SelectItem>
                  <SelectItem value="no_show">Não compareceu</SelectItem>
                </SelectContent>
              </Select>

              <Select value={filters.payment} onValueChange={(value) => setFilters(prev => ({ ...prev, payment: value }))}>
                <SelectTrigger className="w-full bg-background/50">
                  <SelectValue placeholder="Status do pagamento" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Todos os pagamentos</SelectItem>
                  <SelectItem value="pending">Pendente</SelectItem>
                  <SelectItem value="confirmed">Pago</SelectItem>
                  <SelectItem value="cancelled">Cancelado</SelectItem>
                  <SelectItem value="free">Isento</SelectItem>
                </SelectContent>
              </Select>

              <Input
                type="text"
                value={filters.date}
                onChange={(e) => setFilters(prev => ({ ...prev, date: e.target.value }))}
                onTouchStart={(e) => (e.currentTarget.type = 'date')}
                onMouseDown={(e) => (e.currentTarget.type = 'date')}
                onFocus={(e) => (e.currentTarget.type = 'date')}
                onBlur={(e) => (e.currentTarget.type = 'text')}
                className=" flex w-full focus:w-full sm:min-w-40 bg-background/50 "
                placeholder="Filtrar por data"
              />

              <Button 
                variant="outline" 
                onClick={() => setFilters({ status: "", payment: "", date: "", search: "" })}
              >
                Limpar Filtros
              </Button>
            </div>
          </CardContent>
        </Card>

        {employee?.id && (
          <div className="w-full">
            <EmployeeServicePointPicker companyId={company.id} companySlug={company.slug} employeeId={employee.id} canManageQueue={isCompanyOwner || hasPermission('bookings.manage_all') || hasPermission('bookings.edit')} />
          </div>
        )}

        <div className="w-full">
          <IntervalConflictAlerts companyId={company.id} slug={company.slug} />
          <AbsenceRiskAlerts companyId={company.id} bookings={bookings}
            onAction={(booking, mode) => { setReallocateBooking(booking); setReallocateMode(mode); }} />
        </div>

        {/* Chegada e saída: busca por senha, CPF ou nome */}
        {(canManageAllBookings || canManageOwnBookings || isCompanyOwner) && (
          <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20 w-full">
            <CardHeader>
              <CardTitle>Chegada e saída do cliente</CardTitle>
              <CardDescription>
                Busque pela senha de atendimento que o cliente recebeu ao
                agendar, pelo CPF ou pelo nome. Na chegada, marque
                compareceu; na saída, confirme com a mesma senha.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap gap-2">
                <Input
                  aria-label="Buscar por senha, CPF ou nome do cliente"
                  placeholder="Senha de atendimento, CPF ou nome"
                  className="min-h-[44px] flex-1 min-w-[220px]"
                  value={attendanceSearch}
                  onChange={(e) => setAttendanceSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') runAttendanceSearch(attendanceSearch);
                  }}
                />
                <Button className="min-h-[44px]" disabled={attendanceSearchBusy}
                  onClick={() => runAttendanceSearch(attendanceSearch)}>
                  {attendanceSearchBusy ? 'Buscando...' : 'Buscar'}
                </Button>
              </div>
              {attendanceResults !== null && attendanceResults.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  Nenhum agendamento encontrado. Confira a senha ou busque
                  pelo nome/CPF do cliente.
                </p>
              )}
              {(attendanceResults || []).map((row) => {
                const busy = confirmationBusy === row.booking_id;
                const open = ['pending', 'confirmed'].includes(row.booking_status);
                return (
                  <div key={row.booking_id} className="rounded-md border border-primary/30 p-3 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong>{row.client_name || 'Cliente'}</strong>
                      <Badge variant="outline">
                        {paymentAttendanceLabel({
                          paymentMethod: row.payment_method,
                          paymentStatus: row.payment_status,
                        })}
                      </Badge>
                      <Badge variant="secondary">
                        {statusConfig[row.booking_status as keyof typeof statusConfig]?.label || row.booking_status}
                      </Badge>
                      {row.checked_in_at && <Badge variant="secondary">Compareceu</Badge>}
                      {row.checked_out_at && <Badge variant="secondary">Saída registrada</Badge>}
                      {row.confirmation_status && (
                        <Badge variant={row.confirmation_status === 'confirmed' ? 'default' : 'secondary'}>
                          {confirmationLabel({ status: row.confirmation_status })}
                        </Badge>
                      )}
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {row.service_name}
                      {row.employee_name ? ` com ${row.employee_name}` : ''}
                      {' · '}
                      {row.booking_date ? formatDate(row.booking_date) : ''}
                      {row.booking_time ? ` às ${formatTime(row.booking_time)}` : ''}
                      {row.client_cpf ? ` · CPF ${row.client_cpf}` : ''}
                      {row.attendance_code ? ` · Senha ${row.attendance_code}` : ''}
                    </p>
                    {row.checked_out_at && row.confirmation_status === 'awaiting' && (
                      <p className="text-sm text-muted-foreground">
                        Saída registrada: o link de confirmação foi enviado ao
                        cliente (WhatsApp/e-mail) e está na área dele.
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      {!row.checked_out_at && (
                      <Input
                        aria-label="Senha de atendimento informada pelo cliente"
                        inputMode="numeric"
                        placeholder="Senha do cliente"
                        className="min-h-[44px] w-40"
                        value={codeInputs[row.booking_id] || ''}
                        onChange={(e) => setCodeInputs(prev => ({ ...prev, [row.booking_id]: e.target.value }))}
                      />
                      )}
                      {open && !row.checked_in_at && (
                        <>
                          <Button size="sm" className="min-h-[44px]" disabled={busy}
                            onClick={() => registerCheckin(row.booking_id, true)}>
                            {busy ? 'Registrando...' : 'Compareceu (com senha)'}
                          </Button>
                          <Button size="sm" variant="outline" className="min-h-[44px]" disabled={busy}
                            onClick={() => registerCheckin(row.booking_id, false)}>
                            Compareceu (sem senha)
                          </Button>
                        </>
                      )}
                      {(open || row.booking_status === 'completed') &&
                        showCheckoutPassword({ checkedOutAt: row.checked_out_at, confirmationStatus: row.confirmation_status }) && (
                        <>
                          <Button size="sm" className="min-h-[44px]" disabled={busy}
                            onClick={() => confirmCheckout(row.booking_id, true)}>
                            {busy ? 'Confirmando...' : 'Confirmar saída com senha'}
                          </Button>
                          {row.checked_in_at && !row.checked_out_at && (
                            <Button size="sm" variant="outline" className="min-h-[44px]" disabled={busy}
                              onClick={() => confirmCheckout(row.booking_id, false)}>
                              Registrar saída sem senha
                            </Button>
                          )}
                        </>
                      )}
                      {!row.has_attendance_code && open && (
                        <Button size="sm" variant="outline" className="min-h-[44px]" disabled={busy}
                          onClick={() => issueAttendanceCode(row.booking_id)}>
                          Gerar senha para o cliente
                        </Button>
                      )}
                      {open && !row.checked_out_at && (
                        <Button size="sm" variant="outline" className="min-h-[44px]" disabled={busy}
                          onClick={() => printAttendance(row.booking_id, {
                            clientName: row.client_name || 'Cliente', serviceName: row.service_name,
                            employeeName: row.employee_name,
                            dateLabel: row.booking_date ? formatDate(row.booking_date) : null,
                            timeLabel: row.booking_time ? formatTime(row.booking_time) : null,
                          }, !!row.has_attendance_code, row.attendance_code)}>
                          <Printer className="mr-1 h-4 w-4" /> Imprimir senha
                        </Button>
                      )}
                    </div>
                    {issuedCodes[row.booking_id] && (
                      <p className="text-sm">
                        Senha do cliente: <strong>{issuedCodes[row.booking_id]}</strong>
                        {' '}(informe a ele; vale na chegada e na saída)
                      </p>
                    )}
                  </div>
                );
              })}
            </CardContent>
          </Card>
        )}

        {/* Comprovação do cliente: contestações e prazo automático */}
        {(canManageAllBookings || isCompanyOwner) && (
          <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20 w-full">
            <CardHeader>
              <CardTitle>Comprovação de procedimento realizado</CardTitle>
              <CardDescription>
                A comissão do funcionário fixo só nasce com a confirmação do
                cliente, do gestor ou automática depois do prazo.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap items-end gap-2">
                <div>
                  <label className="text-sm text-muted-foreground" htmlFor="auto-hours">
                    Confirmação automática após (horas sem resposta, só com presença: chegada ou saída registrada)
                  </label>
                  <Input id="auto-hours" inputMode="numeric" className="w-28 min-h-[44px]"
                    value={autoHours} onChange={(e) => setAutoHours(e.target.value)} />
                </div>
                <Button className="min-h-[44px]" disabled={confirmationBusy === 'settings'}
                  onClick={saveAutoHours}>
                  {confirmationBusy === 'settings' ? 'Salvando...' : 'Salvar prazo'}
                </Button>
              </div>
              {bookings.filter(b => ['contested','expired_no_presence'].includes(confirmations[b.id]?.status)).length === 0 ? (
                <p className="text-sm text-muted-foreground">Nenhuma contestação ou prazo vencido sem presença pendente.</p>
              ) : (
                bookings.filter(b => ['contested','expired_no_presence'].includes(confirmations[b.id]?.status)).map(b => (
                  <div key={b.id} className="rounded-md border border-destructive/40 p-3 space-y-2">
                    <p className="text-sm">
                      <strong>{b.client?.name || 'Cliente'}</strong>{' '}
                      {confirmations[b.id].status === 'contested'
                        ? 'contestou'
                        : 'não confirmou e não há sinal de presença (sem chegada nem saída registrada) em'}{' '}
                      {b.combo_id ? b.combo?.name : b.service?.name} com {b.employee?.name || 'profissional'}.
                    </p>
                    {confirmations[b.id].contest_reason && (
                      <p className="text-sm text-muted-foreground">
                        Motivo: {confirmations[b.id].contest_reason}
                      </p>
                    )}
                    <Input aria-label="Motivo da decisão do gestor" placeholder="Motivo da decisão"
                      className="min-h-[44px]"
                      value={reasonInputs[b.id] || ''}
                      onChange={(e) => setReasonInputs(prev => ({ ...prev, [b.id]: e.target.value }))} />
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" className="min-h-[44px]" disabled={confirmationBusy === b.id}
                        onClick={() => managerDecide(b.id, true)}>
                        Confirmar procedimento
                      </Button>
                      <Button size="sm" variant="destructive" className="min-h-[44px]"
                        disabled={confirmationBusy === b.id}
                        onClick={() => managerDecide(b.id, false)}>
                        Recusar (sem comissão)
                      </Button>
                      <Button size="sm" variant="outline" className="min-h-[44px]"
                        disabled={confirmationBusy === b.id}
                        onClick={() => managerNoShow(b.id)}>
                        Marcar falta do cliente
                      </Button>
                    </div>
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        )}

        {/* Bookings List */}
        <div className="flex flex-col lg:grid lg:grid-cols-3 w-full  justify-center gap-6 ">
          {filteredBookings.length === 0 ? (
            <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20">
              <CardContent className="text-center py-12">
                <Calendar className="w-12 h-12 text-muted-foreground mx-auto mb-4" />
                <h3 className="text-lg font-semibold mb-2">Nenhum agendamento encontrado</h3>
                <p className="text-muted-foreground">
                  Não há agendamentos que correspondam aos filtros selecionados.
                </p>
              </CardContent>
            </Card>
          ) : (
            filteredBookings.map((booking) => {
              const finalLocked = isFinalLockedStatus(booking.booking_status);
              const noShow = canOnlyReschedule(booking.booking_status);
              const canAct = canActOnBooking(booking);
              const canEdit = canEditBooking(booking);
              const canCancel = canCancelBooking(booking);
              // "Confirmar" é uma ação manual exclusiva de pagamentos no local.
              // Agendamentos automáticos (online confirmado ou brinde) não podem ser
              // confirmados novamente pelo painel.
              const canManuallyConfirm =
                booking.booking_status === 'pending' &&
                booking.payment_method === 'local';
              const showActions = !permissionsLoading && (canEdit || canCancel);

              return (
              <Card key={booking.id} className="flex flex-col card-glow bg-card/50 backdrop-blur-sm border-primary/20 ">
                <CardContent className="relative w-full p-6 flex flex-col  h-full">
                  <div className="w-full flex flex-col">
                    <div className="flex flex-col space-y-4">
                      {/* Status Badges */}
                      <div className="flex w-full gap-2">
                        <Badge variant={statusConfig[booking.booking_status as keyof typeof statusConfig].variant}>
                          <div className={`w-2 h-2 rounded-full ${statusConfig[booking.booking_status as keyof typeof statusConfig].color} mr-1`}></div>
                          {statusConfig[booking.booking_status as keyof typeof statusConfig].label}
                          {booking.booking_status === 'completed' && booking.checked_out_at ? ' · saída registrada' : ''}
                        </Badge>
                        <Badge variant="outline">
                          <div className={`w-2 h-2 rounded-full ${paymentConfig[booking.payment_status as keyof typeof paymentConfig].color} mr-1`}></div>
                          {paymentConfig[booking.payment_status as keyof typeof paymentConfig].label}
                        </Badge>
                        <Badge variant="outline">
                          {localPaymentBadge(booking)}
                        </Badge>
                        {refundLabel(booking.refund_status) && (
                          <Badge variant={booking.refund_status === 'failed' ? 'destructive' : 'secondary'}>
                            {refundLabel(booking.refund_status)}
                          </Badge>
                        )}
                      </div>

                      {/* Service & Price */}
                      <div className=" w-full flex flex-col ">
                        <h3 className=" text-muted-foreground">
                          {booking.combo_id ? "Combo" : "Serviço"}
                        </h3>
                        <div className="flex gap-3 items-center">
                          <p className="font-medium ">
                            {booking.combo_id ? booking.combo?.name : booking.service?.name}
                          </p>
                          <p className=" font-medium text-primary">R$ {booking.price}</p>
                        </div>
                      </div>

                      {/* Professional */}
                      <div>
                        <p className="text-sm text-muted-foreground">Profissional</p>
                        <p className="font-medium">{booking.employee?.name || "Não definido"}</p>
                      </div>

                      {/* Date & Time */}
                      <div className=" w-full flex flex-col">
                        <p className="text-sm text-muted-foreground">Data e Horário</p>
                        <div className="flex items-center gap-2">
                          <Calendar className="w-4 h-4" />
                          <span className="font-medium">{formatDate(booking.booking_date)}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <Clock className="w-4 h-4" />
                          <span className="font-medium">{formatTime(booking.booking_time || booking.start_time)}</span>
                        </div>
                      </div>

                      {/* Client Info */}
                      <div className=" w-full flex justify-between flex-col py-2 border-t border-primary/40 bg-slate-700/5 rounded-lg mt-8 ">
                        <div className="flex flex-col items-center gap-2 mb-2 ">
                          <div className="w-10 h-10 bg-gradient-primary rounded-full flex items-center justify-center">
                            <User className="w-5 h-5 text-white" />
                          </div>
                          <span className="font-medium">{booking.client?.name}</span>
                        </div>
                        <div className="flex flex-col items-center gap-4 text-sm text-muted-foreground">
                          <div className="flex items-center gap-1">
                            <Phone className="w-3 h-3" />
                            {booking.client?.phone}
                          </div>
                          <div className="flex items-center gap-1">
                            <Mail className="w-3 h-3" />
                            {booking.client?.email}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Actions — somente aparece quando o funcionário possui alguma permissão de ação */}
                    {showActions && (
                      <div className="absolute top-5 right-3">
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" className="h-8 w-8 p-0" disabled={finalLocked}>
                              <MoreVertical className="h-4 w-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="bg-card border-primary/20">
                            <DropdownMenuLabel>Ações</DropdownMenuLabel>
                            <DropdownMenuSeparator />

                            {!noShow && canEdit && (
                              <>
                                {canManuallyConfirm && (
                                  <DropdownMenuItem disabled={statusBusyId === booking.id} onClick={() => updateBookingStatus(booking.id, 'confirmed')}>
                                    <Check className="mr-2 h-4 w-4" />
                                    {statusBusyId === booking.id ? 'Confirmando...' : 'Confirmar'}
                                  </DropdownMenuItem>
                                )}
                                <DropdownMenuItem disabled={statusBusyId === booking.id} onClick={() => updateBookingStatus(booking.id, 'completed')}>
                                  <Check className="mr-2 h-4 w-4" />
                                  Marcar como realizado
                                </DropdownMenuItem>
                                <DropdownMenuItem disabled={statusBusyId === booking.id} onClick={() => updateBookingStatus(booking.id, 'no_show', 'no_show')}>
                                  <AlertCircle className="mr-2 h-4 w-4" />
                                  Não compareceu (falta)
                                </DropdownMenuItem>
                                <DropdownMenuItem disabled={statusBusyId === booking.id} onClick={() => updateBookingStatus(booking.id, 'cancelled', 'client_desisted')}>
                                  <AlertCircle className="mr-2 h-4 w-4" />
                                  Cliente compareceu e desistiu
                                </DropdownMenuItem>
                                <DropdownMenuItem disabled={statusBusyId === booking.id} onClick={() => updateBookingStatus(booking.id, 'cancelled', 'company_not_performed')}>
                                  <AlertCircle className="mr-2 h-4 w-4" />
                                  Não realizado pela empresa (devolve 100%)
                                </DropdownMenuItem>
                                <DropdownMenuItem disabled={statusBusyId === booking.id} onClick={() => updateBookingStatus(booking.id, 'cancelled', 'emergency_waived')}>
                                  <Check className="mr-2 h-4 w-4" />
                                  Cancelar liberando a taxa (emergência)
                                </DropdownMenuItem>
                                {canCancel && (
                                  <DropdownMenuItem disabled={statusBusyId === booking.id} onClick={() => updateBookingStatus(booking.id, 'cancelled')}>
                                    <X className="mr-2 h-4 w-4" />
                                    Cancelar
                                  </DropdownMenuItem>
                                )}
                                <DropdownMenuSeparator />
                                {canAct && (
                                  <DropdownMenuItem onClick={() => { setReallocateBooking(booking); setReallocateMode("swap"); }}>
                                    <UserCog className="mr-2 h-4 w-4" />
                                    Realocar p/ outro profissional
                                  </DropdownMenuItem>
                                )}
                              </>
                            )}

                            {canEdit && (
                              <DropdownMenuItem onClick={() => { setReallocateBooking(booking); setReallocateMode("reschedule"); }}>
                                <CalendarClock className="mr-2 h-4 w-4" />
                                Reagendar
                              </DropdownMenuItem>
                            )}

                            {canCancel && !canEdit && (
                              <DropdownMenuItem disabled={statusBusyId === booking.id} onClick={() => updateBookingStatus(booking.id, 'cancelled')}>
                                <X className="mr-2 h-4 w-4" />
                                Cancelar
                              </DropdownMenuItem>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    )}
                  </div>


                      {['cancelled','no_show'].includes(booking.booking_status) && refundLabel(booking.refund_status) && (
                        <div className="mt-4 space-y-2 rounded-lg border border-primary/30 p-3">
                          <p className="text-sm font-medium">{refundLabel(booking.refund_status)}</p>
                          {booking.cancellation_decision_reason && <p className="text-xs text-muted-foreground">{booking.cancellation_decision_reason}</p>}
                          {(Number(booking.cancellation_retained_amount) > 0 || Number(booking.cancellation_refund_amount) > 0) && (
                            <p className="text-xs text-muted-foreground">Retido pela política: R$ {Number(booking.cancellation_retained_amount || 0).toFixed(2)} · A devolver: R$ {Number(booking.cancellation_refund_amount || 0).toFixed(2)}</p>
                          )}
                          {['failed', 'requested', 'processing'].includes(booking.refund_status) &&
                            refundProtocols[booking.id]?.refund_protocol && (
                            <p className="text-xs text-muted-foreground">
                              Protocolo do estorno: <span className="font-mono font-medium text-foreground">{refundProtocols[booking.id].refund_protocol}</span>
                            </p>
                          )}
                          {booking.refund_error && <p className="text-xs text-muted-foreground">{booking.refund_error}</p>}
                          {['failed', 'requested', 'processing'].includes(booking.refund_status) && (
                            <Button size="sm" className="min-h-[44px]" disabled={statusBusyId === booking.id}
                              onClick={() => handleRefundAction(booking, 'retry')}>
                              {statusBusyId === booking.id ? 'Pedindo estorno...' : 'Tentar estorno novamente'}
                            </Button>
                          )}
                          {booking.refund_status === 'manual' && (
                            <>
                              <p className="text-xs text-muted-foreground">Pagamento feito no local não tem estorno online. Devolva ao cliente (dinheiro, maquininha ou Pix da empresa) e confirme aqui para sair da carteira.</p>
                              <Button size="sm" className="min-h-[44px]" disabled={statusBusyId === booking.id}
                                onClick={() => handleRefundAction(booking, 'manual')}>
                                {statusBusyId === booking.id ? 'Confirmando...' : 'Confirmar devolução no local'}
                              </Button>
                            </>
                          )}
                        </div>
                      )}
                      {booking.payment_method === 'local' && !['cancelled', 'no_show'].includes(booking.booking_status) && (
                        <div className="mt-4 space-y-2 rounded-lg border border-primary/30 p-3">
                          {canConfirmLocalPayment(booking) ? (
                            <>
                              <p className="text-sm font-medium">Pagamento no local pendente — R$ {booking.price}</p>
                              <p className="text-xs text-muted-foreground">Quando o cliente pagar na recepção, informe como ele pagou e confirme. Cartão na maquininha e Pix direto entram no saldo da empresa; dinheiro fica no caixa em espécie para a contagem do fim do dia.</p>
                              {canAct ? (
                                <div className="flex flex-wrap gap-2">
                                  <Select value={localPayMethods[booking.id] || 'cash'} onValueChange={(v) => setLocalPayMethods(prev => ({ ...prev, [booking.id]: v }))}>
                                    <SelectTrigger className="min-h-[44px] w-[220px]" aria-label="Como o cliente pagou">
                                      <SelectValue placeholder="Como o cliente pagou" />
                                    </SelectTrigger>
                                    <SelectContent>
                                      {LOCAL_PAYMENT_METHODS.map((m) => (
                                        <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>
                                      ))}
                                    </SelectContent>
                                  </Select>
                                  <Button size="sm" className="min-h-[44px]" disabled={localPayBusyId === booking.id}
                                    onClick={() => confirmLocalPayment(booking)}>
                                    {localPayBusyId === booking.id ? 'Confirmando...' : 'Confirmar recebimento'}
                                  </Button>
                                </div>
                              ) : (
                                <p className="text-xs text-muted-foreground">Sem permissão para confirmar o recebimento — peça à recepção ou ao gestor.</p>
                              )}
                            </>
                          ) : booking.payment_status === 'confirmed' ? (
                            <p className="text-sm">
                              <strong>{localPaymentBadge(booking)}</strong>
                              {booking.local_paid_at ? ` · recebido em ${new Date(booking.local_paid_at).toLocaleString('pt-BR')}` : ''}
                              {' '}· entrou no {localPaymentDestinationLabel(booking.local_payment_method)}
                            </p>
                          ) : null}
                        </div>
                      )}
                      {canAct && ['pending', 'confirmed'].includes(booking.booking_status) && (
                        <div className="mt-4 space-y-2 rounded-lg border border-primary/30 p-3">
                          <div className="flex flex-wrap gap-2">
                            <Badge variant="outline">
                              {localPaymentBadge(booking)}
                            </Badge>
                            {attendanceCodes[booking.id] ? (
                              <Badge variant="secondary">Senha de atendimento enviada ao cliente</Badge>
                            ) : (
                              <Badge variant="secondary">Sem senha de atendimento</Badge>
                            )}
                            {booking.checked_in_at && (
                              <Badge variant="secondary">
                                Compareceu em {new Date(booking.checked_in_at).toLocaleString('pt-BR')}
                              </Badge>
                            )}
                            {booking.checked_out_at && (
                              <Badge variant="secondary">
                                Saída registrada em {new Date(booking.checked_out_at).toLocaleString('pt-BR')}
                              </Badge>
                            )}
                          </div>
                          {issuedCodes[booking.id] && (
                            <p className="text-sm">
                              Senha do cliente: <strong>{issuedCodes[booking.id]}</strong>
                              {' '}(informe a ele; vale na chegada e na saída)
                            </p>
                          )}
                          <Input
                            aria-label="Senha de atendimento informada pelo cliente"
                            inputMode="numeric"
                            placeholder="Senha informada pelo cliente"
                            className="min-h-[44px]"
                            value={codeInputs[booking.id] || ''}
                            onChange={(e) => setCodeInputs(prev => ({ ...prev, [booking.id]: e.target.value }))}
                          />
                          <div className="flex flex-wrap gap-2">
                            {!booking.checked_in_at && (
                              <>
                                <Button size="sm" className="min-h-[44px]"
                                  disabled={confirmationBusy === booking.id}
                                  onClick={() => registerCheckin(booking.id, true)}>
                                  {confirmationBusy === booking.id ? 'Registrando...' : 'Compareceu (com senha)'}
                                </Button>
                                <Button size="sm" variant="outline" className="min-h-[44px]"
                                  disabled={confirmationBusy === booking.id}
                                  onClick={() => registerCheckin(booking.id, false)}>
                                  Compareceu (sem senha)
                                </Button>
                              </>
                            )}
                            {!booking.checked_out_at && (
                            <Button size="sm" className="min-h-[44px]"
                              disabled={confirmationBusy === booking.id}
                              onClick={() => confirmCheckout(booking.id, true)}>
                              {confirmationBusy === booking.id ? 'Confirmando...' : 'Confirmar saída com senha'}
                            </Button>
                            )}
                            {booking.checked_in_at && !booking.checked_out_at && (
                              <Button size="sm" variant="outline" className="min-h-[44px]"
                                disabled={confirmationBusy === booking.id}
                                onClick={() => confirmCheckout(booking.id, false)}>
                                Registrar saída sem senha
                              </Button>
                            )}
                            {!attendanceCodes[booking.id] && (
                              <Button size="sm" variant="outline" className="min-h-[44px]"
                                disabled={confirmationBusy === booking.id}
                                onClick={() => issueAttendanceCode(booking.id)}>
                                Gerar senha para o cliente
                              </Button>
                            )}
                            {!booking.checked_out_at && (
                              <Button size="sm" variant="outline" className="min-h-[44px]"
                                disabled={confirmationBusy === booking.id}
                                onClick={() => printAttendance(booking.id, {
                                  clientName: booking.client?.name || 'Cliente',
                                  serviceName: booking.service?.name, employeeName: booking.employee?.name,
                                  dateLabel: formatDate(booking.booking_date), timeLabel: formatTime(booking.booking_time),
                                }, !!attendanceCodes[booking.id], booking.attendance_code)}>
                                <Printer className="mr-1 h-4 w-4" /> Imprimir senha
                              </Button>
                            )}
                          </div>
                        </div>
                      )}
                      {booking.booking_status === 'completed' && confirmations[booking.id] && (() => {
                        const conf = confirmations[booking.id];
                        const busy = confirmationBusy === booking.id;
                        const canDecide = canManageAllBookings || isCompanyOwner;
                        return (
                          <div className="mt-4 space-y-2 rounded-lg border border-primary/30 p-3">
                            <Badge variant={conf.status === 'confirmed' ? 'default' : conf.status === 'contested' ? 'destructive' : 'secondary'}>
                              {confirmationLabel(conf)}
                            </Badge>
                            {conf.status === 'awaiting' && (
                              <p className="text-xs text-muted-foreground">
                                {conf.presence_signal
                                  ? `Presença registrada (chegada/saída). Sem resposta, confirma automaticamente em ${new Date(conf.deadline_at).toLocaleString('pt-BR')}.`
                                  : `Sem sinal de presença (sem chegada nem saída registrada): se o cliente não confirmar até ${new Date(conf.deadline_at).toLocaleString('pt-BR')}, vence sem comissão e vai para o gestor.`}
                              </p>
                            )}
                            {conf.status === 'expired_no_presence' && (
                              <p className="text-xs text-muted-foreground">
                                Prazo vencido sem confirmação e sem presença: sem comissão.
                                O gestor pode confirmar com motivo ou marcar falta do cliente.
                              </p>
                            )}
                            {conf.status === 'contested' && (
                              <p className="text-xs text-muted-foreground">
                                Motivo: {conf.contest_reason}. Aguardando decisão do gestor.
                              </p>
                            )}
                            {conf.status === 'confirmed' && conf.confirmed_at && (
                              <p className="text-xs text-muted-foreground">
                                {new Date(conf.confirmed_at).toLocaleString('pt-BR')}
                                {conf.decision_reason ? ` · ${conf.decision_reason}` : ''}
                              </p>
                            )}
                            {['awaiting', 'expired_no_presence'].includes(conf.status) && canAct && (
                              <div className="space-y-2">
                                {showCheckoutPassword({ checkedOutAt: booking.checked_out_at, confirmationStatus: conf.status }) ? (
                                <div className="flex gap-2">
                                  <Input aria-label="Senha de atendimento informada pelo cliente" inputMode="numeric"
                                    placeholder="Senha do cliente" className="min-h-[44px]"
                                    value={codeInputs[booking.id] || ''}
                                    onChange={(e) => setCodeInputs(prev => ({ ...prev, [booking.id]: e.target.value }))} />
                                  <Button size="sm" className="min-h-[44px]" disabled={busy}
                                    onClick={() => confirmCheckout(booking.id, true)}>
                                    {busy ? 'Confirmando...' : 'Confirmar saída com senha'}
                                  </Button>
                                </div>
                                ) : (
                                  <p className="text-xs text-muted-foreground">
                                    Saída já registrada: o link de confirmação foi
                                    enviado ao cliente por WhatsApp/e-mail e está na
                                    área dele. Ele clica e confirma.
                                  </p>
                                )}
                                {booking.checked_in_at && !booking.checked_out_at && (
                                  <Button size="sm" variant="outline" className="min-h-[44px] w-full"
                                    disabled={busy} onClick={() => confirmCheckout(booking.id, false)}>
                                    Registrar saída sem senha
                                  </Button>
                                )}
                                {!attendanceCodes[booking.id] && (
                                  <Button size="sm" variant="outline" className="min-h-[44px] w-full"
                                    disabled={busy} onClick={() => issueAttendanceCode(booking.id)}>
                                    Gerar senha para o cliente
                                  </Button>
                                )}
                                {issuedCodes[booking.id] && (
                                  <p className="text-sm">
                                    Senha do cliente: <strong>{issuedCodes[booking.id]}</strong>
                                  </p>
                                )}
                                {booking.checked_out_at && (
                                <Button size="sm" variant="outline" className="min-h-[44px] w-full"
                                  disabled={busy} onClick={() => resendConfirmationLink(booking.id)}>
                                  {busy ? 'Reenviando...' : 'Reenviar link de confirmação ao cliente'}
                                </Button>
                                )}
                              </div>
                            )}
                            {canDecide && ['awaiting', 'contested', 'expired_no_presence'].includes(conf.status) && (
                              <div className="space-y-2">
                                <Input aria-label="Motivo da decisão do gestor" placeholder="Motivo (ex.: cliente sem celular)"
                                  className="min-h-[44px]"
                                  value={reasonInputs[booking.id] || ''}
                                  onChange={(e) => setReasonInputs(prev => ({ ...prev, [booking.id]: e.target.value }))} />
                                <div className="flex flex-wrap gap-2">
                                  <Button size="sm" className="min-h-[44px]" disabled={busy}
                                    onClick={() => managerDecide(booking.id, true)}>
                                    Gestor confirma
                                  </Button>
                                  {conf.status !== 'awaiting' && (
                                    <Button size="sm" variant="destructive" className="min-h-[44px]" disabled={busy}
                                      onClick={() => managerDecide(booking.id, false)}>
                                      Gestor recusa
                                    </Button>
                                  )}
                                  <Button size="sm" variant="outline" className="min-h-[44px]" disabled={busy}
                                    onClick={() => managerNoShow(booking.id)}>
                                    Marcar falta do cliente
                                  </Button>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })()}

                  {booking.notes && (
                    <div className="mt-4 p-3 bg-background/50 rounded-lg">
                      <p className="text-sm text-muted-foreground">
                        <strong>Observações:</strong> {booking.notes}
                      </p>
                    </div>
                  )}
                </CardContent>
              </Card>
            )})
          )}
        </div>
      </div>

      {reallocateBooking && company?.id && (
        <ReallocateDialog
          booking={reallocateBooking}
          companyId={company.id}
          currentUser={currentUser}
          initialMode={reallocateMode}
          onClose={() => setReallocateBooking(null)}
          onDone={() => { setReallocateBooking(null); fetchBookings(company.id); }}
        />
      )}
    </BusinessLayout>
  );
}