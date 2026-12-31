import { useState, useEffect, useRef } from "react";
import { comboDurationMinutes } from "@/lib/comboDuration";
import { useParams, useNavigate, useSearchParams } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { BookingLogo } from "@/components/BookingLogo";
import { Calendar } from "@/components/ui/calendar";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import {
  CalendarDays,
  Clock,
  DollarSign,
  User,
  Mail,
  Phone,
  ArrowLeft,
  Check,
  CreditCard,
  QrCode,
  Receipt,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/lib/supabaseClient";
import { PolicyAcceptance } from "@/components/legal/PolicyAcceptance";
import { getEdgeFunctionUrl } from "@/lib/supabaseHelpers";
import { BookingPaymentDialog } from "@/components/booking/BookingPaymentDialog";
import { getAvailability, filterBookableProfessionals, AVAILABILITY_REASON_LABELS, checkPublicBookingGate, BOOKING_UNAVAILABLE_MESSAGE } from "@/lib/api/availability";
import { applyTheme, getInitialTheme } from "@/components/ThemeToggle";
import { trackMarketing } from "@/lib/marketingIntegrations";
import { getTypographyStyles, getBackgroundStyles, getCardStyles, getButtonStyles } from "@/components/business/personalization/utils";

interface Service {
  id: string;
  name: string;
  description: string;
  price: number;
  duration_minutes: number;
  image_url?: string;
  payment_required?: string;
}

interface Employee {
  id: string;
  name: string;
  email?: string;
  avatar_url?: string;
}

interface Company {
  id: string;
  name: string;
  slug: string;
  logo_url?: string;
}

interface BookingForm {
  client_name: string;
  client_email: string;
  client_phone: string;
  notes: string;
}

export default function ClientBooking() {
  const { slug } = useParams<{ slug: string }>();
  const navigate = useNavigate();
  const { toast } = useToast();

  const [company, setCompany] = useState<Company | null>(null);
  const [services, setServices] = useState<Service[]>([]);
  const [combos, setCombos] = useState<any[]>([]);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [expiryRetryTime, setExpiryRetryTime] = useState<string | null>(null);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loadingEmployees, setLoadingEmployees] = useState(false);
  const [employeesError, setEmployeesError] = useState<string | null>(null);
  const employeesRequestRef = useRef(0);
  const [selectedService, setSelectedService] = useState<Service | null>(null);
  const [selectedEmployee, setSelectedEmployee] = useState<Employee | null>(null);
  const [selectedDate, setSelectedDate] = useState<Date>();
  const [selectedTime, setSelectedTime] = useState<string>("");
  const [availableTimes, setAvailableTimes] = useState<string[]>([]);
  const [availabilityReason, setAvailabilityReason] = useState<string | null>(null);
  const [bookingGate, setBookingGate] = useState<'checking'|'allowed'|'blocked'>('checking');
  const [couponCode, setCouponCode] = useState("");
  const [couponPreview, setCouponPreview] = useState<any>(null);
  const [isApplyingCoupon, setIsApplyingCoupon] = useState(false);

  const [availableDates, setAvailableDates] = useState<Date[]>([]);
  const [isLoadingAvailability, setIsLoadingAvailability] = useState(false);
  const [formData, setFormData] = useState<BookingForm>({
    client_name: "",
    client_email: "",
    client_phone: "",
    notes: ""
  });
  const [isLoading, setIsLoading] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [step, setStep] = useState(1); // 1: Service, 2: Employee, 3: Date, 4: Time, 5: Auth, 6: Confirmation, 7: Payment
  const [user, setUser] = useState<any>(null);
  const [client, setClient] = useState<any>(null);
  const [customization, setCustomization] = useState<any>(null);
  useEffect(()=>{ if(customization?.extra?.integrations) trackMarketing(customization.extra.integrations,"pageview"); },[customization?.extra?.integrations]);
  useEffect(()=>{ if(step===6&&customization?.extra?.integrations) trackMarketing(customization.extra.integrations,"schedule"); },[step,customization?.extra?.integrations]);
  const [pendingEmployeeRestore, setPendingEmployeeRestore] = useState<string | null>(null);
  const [createdBookingId, setCreatedBookingId] = useState<string | null>(null);
  const [acceptedCompanyPolicies, setAcceptedCompanyPolicies] = useState(false);
  const recordPolicyAcceptance = (bookingId: string) => {
    (supabase as any).rpc("record_booking_policy_acceptance", {
      p_booking_id: bookingId, p_source: "landing",
      p_email: client?.email || formData.client_email || null,
    }).then(({ error }: any) => { if (error) console.warn("[policy] aceite:", error.message); });
  };
  const [attendanceCode, setAttendanceCode] = useState<string | null>(null);
  const [paymentSettings, setPaymentSettings] = useState<{ enabled: boolean; mode: string }>({ enabled: false, mode: 'none' });
  const [rewardAchievementId] = useState(() => new URLSearchParams(window.location.search).get('reward_id'));
  const [rewardAchievement, setRewardAchievement] = useState<any>(null);
  // const [paymentDialog, setPaymentDialog] = useState<{
  //   open: boolean;
  //   bookingId?: string;
  //   amount?: number;
  //   allowLater?: boolean;
  //   wasPaid?: boolean;
  //   openedOnce?: boolean;
  // }>({ open: false });
  const [paymentDialog, setPaymentDialog] = useState<{
    open: boolean;
    bookingId?: string;
    paymentId?: string;
    amount?: number;
    originalAmount?: number;
    discountAmount?: number;
    couponCode?: string;
    allowLater?: boolean;
    wasPaid?: boolean;
    openedOnce?: boolean;
    hasPayment?: boolean;
  
    _clientId?: string;
    _serviceId?: string;
    _employeeId?: string;
    _companyId?: string;
    _clientName?: string;
    _clientEmail?: string;
    _clientPhone?: string;
    _notes?: string;
    bookingData?: any;
    sessionKey?: number;
  }>({ open: false });

  useEffect(() => {
    applyTheme(getInitialTheme("client"));
  }, []);

  useEffect(() => {
    fetchCompanyAndServices();
    checkAuthState();
  }, [slug]);

  const checkAuthState = async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (session?.user) {
      setUser(session.user);
      if (company) {
        const { data: clientData } = await supabase
          .from('clients')
          .select('*')
          .eq('user_id', session.user.id)
          .eq('company_id', company.id)
          .single();
        if (clientData) {
          setClient(clientData);
        }
      }
    }
  };

  useEffect(() => {
    if (company) {
      checkAuthState();
    }
  }, [company]);

  useEffect(() => {
    const loadReward = async () => {
      if (!rewardAchievementId || !company || !user || !client || services.length === 0) return;
      const { data, error } = await supabase.from('client_reward_achievements').select('id,reward_name,reward_description,reward_value,reward_service_ids,status,expires_at').eq('id', rewardAchievementId).eq('company_id', company.id).eq('client_id', client.id).maybeSingle();
      if (error || !data) { toast({ title: 'Brinde indisponível', description: 'Esse brinde não está disponível para resgate.', variant: 'destructive' }); return; }
      if (data.status !== 'available' || new Date(data.expires_at) <= new Date()) { toast({ title: 'Brinde expirado', description: 'Esse brinde não pode mais ser resgatado.', variant: 'destructive' }); return; }
      const allowedIds = (data.reward_service_ids || []) as string[];
      const allowedServices = services.filter(s => allowedIds.includes(s.id));
      if (!allowedServices.length) { toast({ title: 'Brinde indisponível', description: 'Nenhum serviço deste brinde está disponível para agendamento.', variant: 'destructive' }); return; }
      setRewardAchievement(data);
      if (!selectedService || !allowedIds.includes(selectedService.id)) { setSelectedService(allowedServices[0]); setStep(2); }
    };
    loadReward();
  }, [rewardAchievementId, company, user, client, services, toast]);

  useEffect(() => {
    // Recarrega ao entrar na etapa do profissional: voltar e recomecar com o
    // mesmo servico nao muda selectedService, entao depender so dele deixava
    // a lista vazia (apagada no Voltar) sem nova busca.
    if (selectedService && company && step === 2) {
      fetchEmployeesForService();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedService?.id, company?.id, step]);

  useEffect(() => {
    if (selectedEmployee && company && selectedService) {
      fetchAvailableDates();
    }
  }, [selectedEmployee, company, selectedService]);

  useEffect(() => {
    if (selectedDate && selectedEmployee && selectedService && company) {
      fetchAvailableTimes();
    }
  }, [selectedDate, selectedEmployee, selectedService, company]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const expiredBookingId = params.get("expired_booking_id");
    if (!expiredBookingId || params.get("action") !== "pay" || !company || !user || !client || !catalogLoaded || services.length === 0) return;
    const guardKey = `local-expiry-retry:${expiredBookingId}`;
    if (sessionStorage.getItem(guardKey) === "loaded") return;

    const restoreExpiredBooking = async () => {
      const { data: oldBooking, error } = await supabase
        .from("bookings")
        .select("id, company_id, client_id, service_id, combo_id, employee_id, booking_date, booking_time, booking_status, payment_method")
        .eq("id", expiredBookingId)
        .eq("company_id", company.id)
        .eq("client_id", client.id)
        .maybeSingle();

      if (error || !oldBooking || oldBooking.booking_status !== "cancelled" || oldBooking.payment_method !== "local") {
        toast({ title: "Solicitação indisponível", description: "Não foi possível recuperar esse agendamento expirado. Você pode fazer um novo agendamento.", variant: "destructive" });
        sessionStorage.setItem(guardKey, "loaded");
        return;
      }

      let service: Service | undefined;
      if (oldBooking.combo_id) {
        const combo = combos.find((item: any) => item.id === oldBooking.combo_id);
        if (combo) service = {
          id: `combo:${combo.id}`,
          name: combo.name,
          description: combo.description || "",
          price: combo.price || combo.combo_price || 0,
          duration_minutes: comboDurationMinutes(combo),
          image_url: combo.image_url || combo.items?.[0]?.service?.image_url,
        };
      } else {
        service = services.find((item) => item.id === oldBooking.service_id);
      }

      if (!service) {
        toast({ title: "Serviço indisponível", description: "Esse serviço ou combo não está mais disponível. Escolha outro para continuar.", variant: "destructive" });
        sessionStorage.setItem(guardKey, "loaded");
        return;
      }

      const { data: oldEmployee } = await supabase
        .from("employees")
        .select("id, name, avatar_url")
        .eq("id", oldBooking.employee_id)
        .eq("company_id", company.id)
        .eq("is_active", true)
        .maybeSingle();

      if (!oldEmployee) {
        toast({ title: "Profissional indisponível", description: "O profissional original não está mais disponível. Escolha outro para continuar.", variant: "destructive" });
        sessionStorage.setItem(guardKey, "loaded");
        return;
      }

      setSelectedService(service);
      setSelectedEmployee(oldEmployee);
      setSelectedDate(new Date(`${oldBooking.booking_date}T12:00:00`));
      setSelectedTime("");
      setExpiryRetryTime(String(oldBooking.booking_time ?? "").slice(0, 5) || null);
      setStep(4);
      sessionStorage.setItem(guardKey, "loaded");
      toast({ title: "Agendamento recuperado", description: "Verificando se o horário original continua disponível antes de prosseguir com o pagamento." });
    };

    void restoreExpiredBooking();
  }, [company, user, client, services, combos, catalogLoaded, toast]);

  useEffect(() => {
    if (customization) {
      const themeData = typeof customization.theme === 'object' && customization.theme !== null
        ? customization.theme as Record<string, any>
        : {};

      const mergedCustomization = {
        ...customization,
        ...themeData
      };

      const bodyCfg = (mergedCustomization as any).body;
      const root = document.documentElement;

      if (bodyCfg) {
        const bgStyles = getBackgroundStyles(bodyCfg);
        if (bgStyles.backgroundColor) root.style.backgroundColor = bgStyles.backgroundColor as string;
        if (bgStyles.background) root.style.background = bgStyles.background as string;

        if (bodyCfg.default_font_family) root.style.setProperty('--font-primary', bodyCfg.default_font_family);
        if (bodyCfg.default_text_color) root.style.setProperty('--text-color', bodyCfg.default_text_color);
        if (bodyCfg.max_width) root.style.setProperty('--max-width', `${bodyCfg.max_width}px`);
      } else {
        if (customization.primary_color) {
          root.style.setProperty('--primary', customization.primary_color);
        }
        if (customization.font_family) {
          root.style.setProperty('--font-primary', customization.font_family);
        }
      }
    }
  }, [customization]);

  useEffect(() => {
    const searchParams = new URLSearchParams(window.location.search);
    const shouldRestore = searchParams.get('restore') === 'true';

    // O estado do agendamento precisa sobreviver ao login/cadastro.
    // Não podemos depender do catálogo completo estar carregado para restaurar:
    // o usuário já escolheu o serviço/profissional antes de autenticar.
    if (shouldRestore && user) {
      const savedState = sessionStorage.getItem('pendingBooking');
      if (!savedState) return;

      try {
        const state = JSON.parse(savedState);

        const savedId: string = state.serviceId || '';
        const isComboId = savedId.startsWith('combo:');
        const rawId = isComboId ? savedId.replace('combo:', '') : savedId;

        // Primeiro tenta o objeto já carregado. Se o catálogo ainda não estiver
        // disponível (ou estiver vazio após a troca anon -> authenticated),
        // usa o snapshot salvo antes do login.
        const service = !isComboId ? services.find(s => s.id === rawId) : null;
        const combo = isComboId ? combos.find(c => c.id === rawId) : null;

        if (service) {
          setSelectedService(service);
        } else if (combo) {
          const comboAsService: Service = {
            id: `combo:${combo.id}`,
            name: combo.name,
            description: combo.description || '',
            price: combo.price || combo.combo_price || 0,
            duration_minutes: comboDurationMinutes(combo),
            image_url: combo.image_url || combo.items?.[0]?.service?.image_url,
          };
          setSelectedService(comboAsService);
        } else if (state.service) {
          setSelectedService(state.service as Service);
        }

        if (state.employeeId) {
          setPendingEmployeeRestore(state.employeeId);
        }
        if (state.employee) {
          setSelectedEmployee(state.employee as Employee);
        }

        if (state.date) setSelectedDate(new Date(state.date));
        if (state.time) setSelectedTime(state.time);
        if (state.formData) {
          setFormData((current) => ({ ...current, ...state.formData }));
        }

        // O login é feito a partir do step 5. Depois da autenticação,
        // retomamos exatamente a confirmação, sem voltar ao catálogo.
        setStep(state.resumeStep || 5);

        sessionStorage.removeItem('pendingBooking');
        window.history.replaceState({}, '', `/${slug}/agendar`);
      } catch (e) {
        console.error('Error restoring booking state:', e);
      }
    }
  }, [user, services, combos, slug]);

  useEffect(() => {
    if (pendingEmployeeRestore && employees.length > 0) {
      const employee = employees.find(e => e.id === pendingEmployeeRestore);
      if (employee) {
        setSelectedEmployee(employee);
      }
      setPendingEmployeeRestore(null);
    }
  }, [pendingEmployeeRestore, employees]);

  const fetchCompanyAndServices = async () => {
    setCatalogLoaded(false);
    try {
      const { data: companyData, error: companyError } = await supabase
        .from('companies')
        .select('id, name, slug')
        .eq('slug', slug)
        .single();

      if (companyError) throw companyError;
      if (!companyData) {
        navigate('/404');
        return;
      }

      setCompany(companyData);
      setBookingGate((await checkPublicBookingGate(companyData.id)) ? 'allowed' : 'blocked');

      const { data: customizationData } = await supabase
        .from('company_customizations')
        .select('*')
        .eq('company_id', companyData.id)
        .maybeSingle();

      setCustomization(
        customizationData
          ? { ...customizationData, ...((customizationData as any).theme || {}) }
          : null
      );

      const { data: paymentData } = await supabase
        .from('company_payment_settings')
        .select('payment_mode, wallet_public_code, online_wallet_code')
        .eq('company_id', companyData.id)
        .maybeSingle();
      const linked = !!paymentData?.wallet_public_code && !!paymentData?.online_wallet_code && String(paymentData.online_wallet_code).toUpperCase() === String(paymentData.wallet_public_code).toUpperCase();
      const mode = linked ? (paymentData?.payment_mode || 'none') : 'none';
      setPaymentSettings({ enabled: mode !== 'none', mode });

      const { data: servicesData, error: servicesError } = await supabase
        .from('services')
        .select('*')
        .eq('company_id', companyData.id)
        .eq('is_active', true);

      if (servicesError) throw servicesError;
      setServices(servicesData || []);

      const { data: combosData, error: combosError } = await supabase
       .from('service_combos')
       .select('*, items:service_combo_items(*)')
       .eq('company_id', companyData.id)
       .eq('is_active', true)
       .order('name');

     if (combosError) {
       console.error('Error fetching combos:', combosError);
       setCombos([]);
     } else {
       const serviceIds = Array.from(
         new Set(
           (combosData || [])
             .flatMap((c: any) => (c.items || []).map((it: any) => it.service_id))
             .filter(Boolean)
         )
       );

       let servicesMap: Record<string, any> = {};
       if (serviceIds.length > 0) {
         const { data: servicesList } = await supabase
           .from('services')
           .select('id, name, price, image_url, duration_minutes')
           .in('id', serviceIds);
         servicesMap = (servicesList || []).reduce((acc: any, s: any) => {
           acc[s.id] = s;
           return acc;
         }, {});
       }

       const combosWithServices = (combosData || []).map((c: any) => ({
         ...c,
         items: (c.items || []).map((it: any) => ({
           ...it,
           service: servicesMap[it.service_id] || null,
         })),
       }));

       setCombos(combosWithServices);
     }
     setCatalogLoaded(true);

    } catch (error) {
      console.error("Erro ao carregar dados:", error);
      toast({
        title: "Erro",
        description: "Não foi possível carregar os dados da empresa.",
        variant: "destructive"
      });
    }
  };

  const generateCustomStyles = () => {
    if (!customization) return {};

    const styles: any = {};

    if (customization.font_family) {
      styles['--font-family'] = customization.font_family;
    }

    if (customization.font_color_type === "gradient" && customization.font_gradient && customization.font_gradient.colors) {
      const direction = customization.font_gradient.direction || "to right";
      const colors = customization.font_gradient.colors.join(", ");
      styles['--font-color'] = `linear-gradient(${direction}, ${colors})`;
      styles['--font-gradient'] = true;
    } else if (customization.font_color) {
      styles['--font-color'] = customization.font_color;
      styles['--font-gradient'] = false;
    }

    if (
      customization.cards_color_type === "gradient" &&
      customization.cards_gradient &&
      customization.cards_gradient.colors &&
      customization.cards_gradient.colors.length > 1
    ) {
      const direction = customization.cards_gradient.direction || "to right";
      const colors = customization.cards_gradient.colors.join(", ");
      styles['--cards-background'] = `linear-gradient(${direction}, ${colors})`;
    } else if (customization.cards_color) {
      styles['--cards-background'] = customization.cards_color;
    }

    styles.logoUrl = customization.logo_url || null;

    return styles;
  };

  const handleSelectCombo = (combo: any) => {
    const synthetic: Service = {
      id: `combo:${combo.id}`,
      name: combo.name,
      description: combo.description || "",
      price: combo.price || combo.combo_price || 0,
      duration_minutes: comboDurationMinutes(combo),
      image_url: combo.items?.[0]?.service?.image_url
    };
    setSelectedService(synthetic);
  };

  const fetchEmployeesForService = async () => {
    if (!selectedService || !company) return;
    const requestId = ++employeesRequestRef.current;
    const isCurrent = () => employeesRequestRef.current === requestId;
    setLoadingEmployees(true);
    setEmployeesError(null);

    try {

      if (selectedService.id?.startsWith?.('combo:')) {
        const comboId = selectedService.id.replace('combo:', '');
        const combo = combos.find(c => c.id === comboId);
        if (!combo) {
          if (isCurrent()) setEmployees([]);
          return;
        }

        const serviceIds = (combo.items || []).map((it: any) => it.service_id).filter(Boolean);
        if (serviceIds.length === 0) {
          if (isCurrent()) setEmployees([]);
          return;
        }

        const { data: esData, error: esError } = await supabase
          .from('employee_services')
          .select('employee_id, service_id')
          .in('service_id', serviceIds);

        if (esError) throw esError;

        const counts: Record<string, number> = {};
        (esData || []).forEach((row: any) => {
          counts[row.employee_id] = (counts[row.employee_id] || 0) + 1;
        });

        const eligibleEmployeeIds = Object.keys(counts).filter(empId => counts[empId] === serviceIds.length);
        if (eligibleEmployeeIds.length === 0) {
          if (isCurrent()) setEmployees([]);
          return;
        }

        const { data: employeesData } = await supabase
          .from('employees')
          .select('id, name, avatar_url')
          .in('id', eligibleEmployeeIds)
          .eq('company_id', company.id)
          .eq('is_active', true)
          .eq('performs_client_service', true);

        const bookableCombo = await filterBookableProfessionals(employeesData || [], company.id, serviceIds[0]);
        if (isCurrent()) setEmployees(bookableCombo);
        return;
      }

      const { data: employeesData, error } = await supabase
        .from('employees')
        .select(`
          id,
          name,
          avatar_url,
          employee_services!inner(
            service_id
          )
        `)
        .eq('company_id', company.id)
        .eq('is_active', true)
        .eq('performs_client_service', true)
        .eq('employee_services.service_id', selectedService.id);

      if (error) throw error;
      const bookable = await filterBookableProfessionals(employeesData || [], company.id, selectedService.id);
      if (isCurrent()) setEmployees(bookable);
    } catch (error) {
      console.error("Erro ao carregar funcionários:", error);
      if (isCurrent()) {
        setEmployeesError("Não foi possível carregar os profissionais agora. Confira a conexão e tente de novo.");
      }
    } finally {
      if (isCurrent()) setLoadingEmployees(false);
    }
  };

  const fetchAvailableDates = async () => {
    if (!selectedEmployee || !company || !selectedService) return;

    setIsLoadingAvailability(true);
    setAvailabilityReason(null);
    try {
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      const next30Days = Array.from({ length: 31 }, (_, i) => {
        const d = new Date(today);
        d.setDate(today.getDate() + i);
        return d;
      });

      const datePromises = next30Days.map(async (date) => {
        const dateStr = format(date, 'yyyy-MM-dd');
        try {
          if (selectedService.id?.startsWith?.('combo:')) {
            const comboId = selectedService.id.replace('combo:', '');
            const combo = combos.find(c => c.id === comboId);
            if (!combo) return { date: null, reason: 'service_not_found', error: null };
            const serviceIds = (combo.items || []).map((it: any) => it.service_id).filter(Boolean);

            if (serviceIds.length > 0) {
              const { slots, reason, error } = await getAvailability({
                data: {
                  company_id: company.id,
                  service_id: serviceIds[0],
                  employee_id: selectedEmployee.id,
                  date: dateStr
                }
              });
              if (slots && !error && slots.length > 0) {
                return { date, reason: null, error: null };
              }
              return { date: null, reason: reason ?? null, error: error ?? null };
            }
            return { date: null, reason: 'service_not_found', error: null };
          }

          const { slots, reason, error } = await getAvailability({
            data: {
              company_id: company.id,
              service_id: selectedService.id,
              employee_id: selectedEmployee.id,
              date: dateStr
            }
          });

          if (slots && !error && slots.length > 0) {
            return { date, reason: null, error: null };
          }
          return { date: null, reason: reason ?? null, error: error ?? null };
        } catch (err) {
          return {
            date: null,
            reason: 'error',
            error: err instanceof Error ? err.message : 'Erro ao consultar disponibilidade',
          };
        }
      });

      const results = await Promise.all(datePromises);
      const availableDateResults = results.map((result) => result.date).filter((d): d is Date => d !== null);
      setAvailableDates(availableDateResults);

      if (availableDateResults.length === 0) {
        const firstProblem = results.find((result) => result.reason === 'booking_unavailable') ?? results.find((result) => result.error || result.reason);
        setAvailabilityReason(firstProblem?.reason ?? null);
      }
    } catch (error) {
      console.error("Erro ao carregar datas disponíveis:", error);
      toast({
        title: "Erro",
        description: "Não foi possível carregar as datas disponíveis.",
        variant: "destructive"
      });
    } finally {
      setIsLoadingAvailability(false);
    }
  };

  const fetchAvailableTimes = async () => {
    if (!selectedDate || !selectedEmployee || !selectedService || !company) return;

    setIsLoadingAvailability(true);
    const publishAvailableTimes = (times: string[]) => {
      setAvailableTimes(times);
      const target = expiryRetryTime;
      if (target) {
        const match = times.find((time) => String(time).slice(0, 5) === target);
        if (match) {
          setSelectedTime(String(match).slice(0, 5));
          toast({ title: "Horário ainda disponível", description: "O horário original foi validado. Você pode continuar para o pagamento." });
        } else {
          setSelectedTime("");
          toast({ title: "Horário indisponível", description: "O horário original já não está disponível. Escolha outro horário para continuar com o pagamento.", variant: "destructive" });
        }
        setExpiryRetryTime(null);
      }
    };
    try {
      const dateStr = format(selectedDate, 'yyyy-MM-dd');

      if (selectedService.id?.startsWith?.('combo:')) {
        const comboId = selectedService.id.replace('combo:', '');
        const combo = combos.find(c => c.id === comboId);
        const firstServiceId = combo?.items?.[0]?.service_id;
        if (!firstServiceId) {
          publishAvailableTimes([]);
          return;
        }

        const { slots, error } = await getAvailability({
          data: {
            company_id: company.id,
            service_id: firstServiceId,
            employee_id: selectedEmployee.id,
            date: dateStr
          }
        });

        if (error) throw new Error(error);

        if (slots && slots.length > 0) {
          publishAvailableTimes(slots.map((s: any) => typeof s === 'string' ? s : s.time));
          return;
        } else {
          publishAvailableTimes([]);
          return;
        }

      }

      const { slots, reason, error } = await getAvailability({
        data: {
          company_id: company.id,
          service_id: selectedService.id,
          employee_id: selectedEmployee.id,
          date: dateStr
        }
      });

      if (error && !slots) throw new Error(error);

      setAvailabilityReason(reason ?? null);
      if (slots && slots.length > 0) {
        publishAvailableTimes(slots.map((slot: any) => typeof slot === 'string' ? slot : slot.time));
      } else {
        publishAvailableTimes([]);
      }


    } catch (error) {
      console.error("Erro ao carregar horários:", error);
      toast({
        title: "Erro",
        description: "Não foi possível carregar os horários disponíveis.",
        variant: "destructive"
      });
      publishAvailableTimes([]);
    } finally {
      setIsLoadingAvailability(false);
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const { name, value } = e.target;
    setFormData(prev => ({ ...prev, [name]: value }));
  };

  /**
   * Senha de atendimento: nasce com o agendamento criado e vale na
   * chegada (marcar compareceu) e na saída (confirmar saída).
   * Best-effort: se falhar, o agendamento continua válido e a
   * equipe busca pelo nome/CPF ou gera a senha no painel.
   */
  const issueAttendanceCode = async (bookingId: string): Promise<string | null> => {
    try {
      const { data, error } = await supabase.rpc('booking_attendance_code_issue', {
        p_booking_id: bookingId,
        p_regenerate: false,
      });
      const code = !error && data?.length ? data[0].code : null;
      if (code) setAttendanceCode(code);
      return code;
    } catch (e) {
      console.warn('[attendance-code] issue failed:', e);
      return null;
    }
  };

  /** E-mail com a senha de atendimento (best-effort, nunca quebra o fluxo). */
  const sendAttendanceCodeEmail = (bookingId: string, code: string | null) => {
    supabase.functions
      .invoke('send-client-confirmation', {
        body: {
          booking_attendance_code: true,
          booking_id: bookingId,
          attendance_code: code,
        },
      })
      .catch((e: any) => console.warn('[attendance-code] email failed:', e));
  };

  /**
   * Coleta dados do cliente e abre o diálogo de pagamento.
   * O booking NÃO é criado aqui — só após confirmação do pagamento (onPaid) ou escolha
   * explícita de 'Pagar no local' (onPayLater). Até lá, o slot não é reservado e o
   * agendamento não aparece em lugar nenhum (nem no painel da empresa).
   */
  const handleBookingSubmit = async () => {
    if (!acceptedCompanyPolicies) {
      toast({ title: "Aceite as políticas", description: "Leia e aceite a Política de Cancelamento e a Privacidade/LGPD da empresa para confirmar.", variant: "destructive" });
      return;
    }
    if (!selectedService || !selectedEmployee || !selectedDate || !selectedTime || !company) return;
    if (isSubmitting) return;

    setIsSubmitting(true);
    setIsLoading(true);
    try {
      // Garante que o cliente existe (sem criar booking ainda)
      let clientId: string | undefined;

      if (user && client?.id) {
        clientId = client.id;
      } else {
        const { data: clientData, error: clientError } = await supabase
          .from('clients')
          .upsert([
            {
              company_id: company.id,
              name: formData.client_name,
              email: formData.client_email,
              phone: formData.client_phone
            }
          ], {
            onConflict: 'company_id,email',
            ignoreDuplicates: false
          })
          .select()
          .single();

        if (clientError) throw clientError;
        clientId = clientData?.id;
      }

      if (!clientId) {
        throw new Error('Não foi possível identificar o cliente.');
      }

      // Fluxo específico de brinde grátis: não abre pagamento.
      if (rewardAchievement && effectivePrice === 0) {
        const bookingData = buildBookingData(clientId);
        const { data: booking, error: bookingError } = await supabase
          .from('bookings')
          .insert([{
            ...bookingData,
            booking_status: 'confirmed',
            payment_status: 'free',
            payment_method: 'reward',
          }])
          .select()
          .single();

        if (bookingError || !booking) {
          throw bookingError ?? new Error('Não foi possível registrar o agendamento do brinde.');
        }

        const { data: redeemed, error: redeemError } = await supabase.rpc('redeem_client_reward', {
          p_achievement_id: rewardAchievementId,
          p_booking_id: booking.id,
        });

        if (redeemError || !redeemed) {
          console.error('[REWARD] Falha ao marcar brinde grátis como resgatado:', redeemError);
          toast({
            title: 'Atenção',
            description: 'O agendamento foi criado, mas não foi possível concluir o resgate do brinde. Entre em contato com a empresa.',
            variant: 'destructive',
          });
          return;
        }

        setCreatedBookingId(booking.id); recordPolicyAcceptance(booking.id);
        setPaymentDialog(prev => ({
          ...prev,
          open: false,
          wasPaid: false,
          bookingId: booking.id,
        }));
        setStep(6);

        const rewardCode = await issueAttendanceCode(booking.id);
        supabase.functions
          .invoke('notify-booking-event', {
            body: {
              booking_id: booking.id,
              event_key: 'booking_confirmed',
              attendance_code: rewardCode,
            },
          })
          .catch((e: any) => console.warn('[notify-booking-event] failed:', e));
        sendAttendanceCodeEmail(booking.id, rewardCode);

        toast({
          title: 'Brinde resgatado!',
          description: 'Seu agendamento foi confirmado gratuitamente.',
        });
        return;
      }

      // Fluxo normal ou brinde com valor:
      // NÃO cria booking aqui. Apenas abre o dialog de pagamento.
      // O booking será criado SOMENTE dentro de onPaid (após pagamento confirmado)
      // ou onPayLater (usuário escolhe explicitamente 'Pagar no local').
      setPaymentDialog({
        open: true,
        bookingId: undefined, // ainda não existe
        sessionKey: Date.now(),
        amount: couponPreview ? Number(couponPreview.discounted_amount) : effectivePrice,
        originalAmount: Number(selectedService?.price ?? effectivePrice),
        discountAmount: couponPreview ? Number(couponPreview.discount_amount) : 0,
        couponCode: couponPreview?.code || undefined,
        allowLater: !couponPreview,
        openedOnce: false,
        hasPayment: false,
        // Dados do cliente para o dialog usar na criação do booking
        _clientId: clientId,
        _serviceId: selectedService?.id || '',
        _employeeId: selectedEmployee?.id || '',
        _companyId: company.id,
        _clientName: client?.name || formData.client_name,
        _clientEmail: client?.email || formData.client_email,
        _clientPhone: client?.phone || formData.client_phone,
        _notes: formData.notes,
        // O checkout online direto ainda não possui booking_id.
        // O dialog precisa receber o snapshot completo do agendamento
        // para criar o hold e gerar o pagamento (PIX/cartão) sem booking prévio.
        bookingData: buildBookingData(clientId),
      });
    } catch (error) {
      console.error("Erro ao preparar agendamento:", error);
      toast({
        title: "Erro",
        description: "Não foi possível iniciar o agendamento. Tente novamente.",
        variant: "destructive"
      });
    } finally {
      setIsSubmitting(false);
      setIsLoading(false);
    }
  };

  /**
   * Abre o dialog de pagamento para o booking já criado.
   * Usado quando o usuário volta ao step 6 e clica em 'Pagar agora'.
   */
  const openPaymentDialog = () => {
    if (!createdBookingId || !company) return;
    setPaymentDialog(prev => ({
      ...prev,
      open: true,
      bookingId: createdBookingId,
      amount: effectivePrice,
      allowLater: false,
      openedOnce: true,
      // O booking já foi criado pelo fluxo "Pagar no local".
      // Ao reabrir o pagamento, o dialog ainda precisa dos dados do
      // agendamento para criar o hold e gerar o pagamento online.
      bookingData: (client?.id || paymentDialog._clientId)
        ? buildBookingData(client?.id || paymentDialog._clientId!)
        : prev.bookingData,
    }));
  };

  const colorLuminance = (value?: string) => {
    const raw = (String(value || '').trim().toLowerCase().match(/#[0-9a-f]{3,6}|rgba?\([^)]+\)|hsla?\([^)]+\)|black|white/)?.[0] || '');
    const hex = raw.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
      const h = hex[1].length === 3 ? hex[1].split('').map(c => c + c).join('') : hex[1];
      const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    const rgb = raw.match(/^rgba?\(\s*(\d+(?:\.\d+)?)[, ]+(\d+(?:\.\d+)?)[, ]+(\d+(?:\.\d+)?)/);
    if (rgb) return (0.2126 * Number(rgb[1]) + 0.7152 * Number(rgb[2]) + 0.0722 * Number(rgb[3])) / 255;
    const hsl = raw.match(/^hsla?\(\s*[\d.]+(?:deg)?[, ]+[\d.]+%[, ]+([\d.]+)%/);
    if (hsl) return Number(hsl[1]) / 100;
    if (raw === 'black') return 0;
    if (raw === 'white') return 1;
    return null;
  };
  const readableOn = (background?: string, preferred?: string) => {
    const bg = colorLuminance(background);
    const fg = colorLuminance(preferred);
    if (bg == null) return preferred;
    if (bg <= 0.35) return fg != null && fg >= 0.65 ? preferred : '#f8fafc';
    if (bg >= 0.65) return fg != null && fg <= 0.35 ? preferred : '#0f172a';
    return preferred;
  };
  const cardBackground = (section: "services" | "professionals") => {
    const styles: Record<string, any> = { ...getCardStyles(customization?.[section]?.cards) };
    return styles.backgroundColor || styles.background || customStyles["--cards-background"] || '#ffffff';
  };

  const stepCardStyles = (section: "services" | "professionals"): Record<string, any> => {
    const cfg = customization?.[section]?.cards;
    const styles: Record<string, any> = { ...getCardStyles(cfg) };
    if (!cfg?.has_border) delete styles.border;
    if (!styles.background && !styles.backgroundColor) {
      styles.background = customStyles["--cards-background"];
    }
    if (!styles.fontFamily && customStyles["--font-family"]) {
      styles.fontFamily = customStyles["--font-family"];
    }
    // Fundo preto da personalização nunca herda fonte preta do container.
    styles.color = readableOn(cardBackground(section), styles.color || customStyles["--font-color"]);
    return styles;
  };

  const stepCardTypography = (
    section: "services" | "professionals",
    key: "title_typography" | "description_typography" | "price_typography"
  ) => {
    const style: Record<string, any> = { ...getTypographyStyles(customization?.[section]?.cards?.[key], customization?.body) };
    style.color = readableOn(cardBackground(section), style.color || customStyles["--font-color"]);
    return style;
  };

  const customStyles = generateCustomStyles();

  const steps = customization?.steps || {};
  const cfgServices = steps.services || {};
  const cfgProfessional = steps.professional || {};
  const cfgCalendar = steps.calendar || {};
  const cfgSlots = steps.slots || {};
  const cfgLogin = steps.login || {};
  const cfgConfirm = steps.confirmation || {};

  const luminance = colorLuminance;
  const stepContainerBase = (cfg: any): React.CSSProperties => {
    const bg = cfg?.container_background_type === 'gradient' && cfg?.container_background_gradient
      ? `linear-gradient(${cfg.container_background_gradient.angle || 0}deg, ${cfg.container_background_gradient.colors?.join(', ') || ''})`
      : cfg?.container_background_color || '#ffffff';
    const lum = luminance(cfg?.container_background_color || '#ffffff');
    // Fundo claro nunca pode herdar texto branco da personalização (confirmação ilegível).
    return {
      background: bg,
      color: lum != null && lum > 0.55 ? '#0f172a' : lum != null && lum <= 0.35 ? '#f8fafc' : undefined,
      borderRadius: cfg?.container_border_radius != null ? `${cfg.container_border_radius}px` : '12px',
      border: cfg?.container_border_color ? `${cfg.container_border_width ?? 1}px solid ${cfg.container_border_color}` : undefined,
    };
  };

  const stepBtnStyle = (cfg: any, isHover = false): React.CSSProperties => {
    if (!cfg) return { backgroundColor: '#3b82f6', color: '#fff', borderRadius: '8px', padding: '10px 24px' };
    return getButtonStyles(cfg, isHover);
  };

  const stepTitleStyle = (cfg: any, containerCfg?: any): React.CSSProperties => {
    const style: any = { ...getTypographyStyles(cfg, customization?.body) };
    style.color = readableOn(containerCfg?.container_background_color || '#ffffff', style.color);
    return style;
  };
  const stepCheckColor = (cfg: any) => cfg?.check_color || '#3b82f6';
  const cfgPayment = steps.payment || {};
  // Item (serviço/profissional): card próprio do step vence; sem ele, herda
  // o card da seção da landing (comportamento anterior).
  const itemCardStyles = (cfg: any, section: "services" | "professionals", selected: boolean): React.CSSProperties => {
    const base: Record<string, any> = cfg?.item_card ? { ...getCardStyles(cfg.item_card) } : { ...stepCardStyles(section) };
    if (cfg?.item_card && !cfg.item_card.has_border) delete base.border;
    if (selected) {
      if (cfg?.item_selected_background_color) { base.background = cfg.item_selected_background_color; delete base.backgroundColor; }
      const bw = cfg?.item_card?.border_width ?? 2;
      base.border = `${bw}px solid ${cfg?.item_selected_border_color || '#22c55e'}`;
      if (cfg?.item_selected_text_color) base.color = cfg.item_selected_text_color;
    }
    return base as React.CSSProperties;
  };
  const itemTypo = (cfg: any, section: "services" | "professionals", key: "title_typography" | "description_typography" | "price_typography", selected: boolean) => {
    const style: Record<string, any> = cfg?.item_card?.[key]
      ? { ...getTypographyStyles(cfg.item_card[key], customization?.body) }
      : { ...stepCardTypography(section, key) };
    if (selected && cfg?.item_selected_text_color) style.color = cfg.item_selected_text_color;
    return style;
  };
  const summaryStyles = (cfg: any): React.CSSProperties => ({
    background: cfg?.summary_background_color || 'rgba(0,0,0,0.05)',
    border: cfg?.summary_border_width ? `${cfg.summary_border_width}px solid ${cfg.summary_border_color || '#e2e8f0'}` : undefined,
    borderRadius: `${cfg?.summary_border_radius ?? 8}px`,
  });
  const summaryLabel = (cfg: any) => getTypographyStyles(cfg?.summary_label_typography, customization?.body);
  const summaryValue = (cfg: any) => getTypographyStyles(cfg?.summary_value_typography, customization?.body);
  const inputStyles = (cfg: any): React.CSSProperties => ({
    background: cfg?.input_background_color || undefined,
    color: cfg?.input_text_color || undefined,
    borderColor: cfg?.input_border_color || undefined,
    borderRadius: cfg?.input_border_radius != null ? `${cfg.input_border_radius}px` : undefined,
  });
  const inputLabelStyle = (cfg: any) => getTypographyStyles(cfg?.input_label_typography, customization?.body);
  const sectionLabelStyle = (cfg: any) => getTypographyStyles(cfg?.section_label_typography, customization?.body);

  const isPayLater = paymentDialog._clientId != null && createdBookingId == null;
  const isPaid = paymentDialog.wasPaid === true;
  const effectivePrice = rewardAchievement ? Number(rewardAchievement.reward_value ?? 0) : Number(selectedService?.price ?? 0);

  const applyBookingCoupon = async () => {
    if (!company || !selectedService || !couponCode.trim()) {
      toast({ title: "Informe o cupom", description: "Digite o código promocional para validá-lo.", variant: "destructive" });
      return;
    }
    if (rewardAchievement || effectivePrice <= 0) {
      toast({ title: "Cupom indisponível", description: "Cupons promocionais não se aplicam a brindes.", variant: "destructive" });
      return;
    }
    const isCombo = selectedService.id.startsWith("combo:");
    setIsApplyingCoupon(true);
    setCouponPreview(null);
    try {
      const { data, error } = await supabase.rpc("preview_company_service_coupon", {
        p_company_id: company.id,
        p_code: couponCode.trim().toUpperCase(),
        p_service_id: isCombo ? null : selectedService.id,
        p_combo_id: isCombo ? selectedService.id.replace("combo:", "") : null,
      });
      if (error) throw error;
      setCouponPreview(data);
      setCouponCode(String(data.code || couponCode).toUpperCase());
      toast({
        title: "Cupom aplicado!",
        description: `Você economiza R$ ${Number(data.discount_amount).toFixed(2)} no pagamento online.`,
      });
    } catch (error: any) {
      setCouponPreview(null);
      toast({
        title: "Cupom não aplicado",
        description: error?.message || "Não foi possível validar esse cupom.",
        variant: "destructive",
      });
    } finally {
      setIsApplyingCoupon(false);
    }
  };

  useEffect(() => {
    setCouponCode("");
    setCouponPreview(null);
  }, [selectedService?.id]);

  const renderStep = () => {
    switch (step) {
      case 1:
        return (
          <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20 [&_.text-muted-foreground]:text-inherit [&_.text-muted-foreground]:opacity-70" style={stepContainerBase(cfgServices)}>
            <CardHeader>
              <CardTitle style={stepTitleStyle(cfgServices.title_typography, cfgServices)}>
                {cfgServices.title_typography?.text || 'Escolha o Serviço'}
              </CardTitle>
              <CardDescription style={stepTitleStyle(cfgServices.description_typography, cfgServices)}>
                {cfgServices.description_typography?.text || 'Selecione o serviço desejado'}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid gap-4" >
                {combos.map((combo) => {
                  const synthetic: Service = {
                    id: `combo:${combo.id}`,
                    name: combo.name,
                    description: combo.description || '',
                    price: combo.price || combo.combo_price || 0,
                    duration_minutes: comboDurationMinutes(combo),
                    image_url: combo.items?.[0]?.service?.image_url
                  };
                  return (
                    <div
                      key={`combo-${combo.id}`}
                      className={`p-4 border-2 rounded-lg cursor-pointer transition-all ${selectedService?.id === synthetic.id ? "border-primary bg-primary/10" : "border-primary/20 hover:border-primary/50"}`}
                      style={itemCardStyles(cfgServices, "services", selectedService?.id === synthetic.id)}
                      onClick={() => handleSelectCombo(combo)}
                    >
                      <div className="flex justify-between items-start gap-3">
                        <div className="flex gap-3 flex-1 min-w-0">
                          {(combo.image_url || synthetic.image_url) && (
                            <img
                              src={combo.image_url || synthetic.image_url}
                              alt={combo.name}
                              className="w-16 h-16 rounded-md object-cover flex-shrink-0"
                            />
                          )}
                          <div className="min-w-0">
                            <h3 style={itemTypo(cfgServices, "services", "title_typography", selectedService?.id === synthetic.id)} className="font-semibold text-lg">{combo.name}</h3>
                            <p style={itemTypo(cfgServices, "services", "description_typography", selectedService?.id === synthetic.id)} className="text-muted-foreground text-sm mb-2">{combo.description}</p>

                            <div className="flex gap-4 text-sm flex-wrap">
                              <div className="flex items-center gap-1">
                                <Clock className="w-4 h-4" />
                                {synthetic.duration_minutes} min
                              </div>
                              <div className="flex items-center gap-1" style={itemTypo(cfgServices, "services", "price_typography", selectedService?.id === synthetic.id)}>
                                <DollarSign className="w-4 h-4" />
                                R$ {synthetic.price.toFixed(2)}
                              </div>

                            </div>
                          </div>
                        </div>
                        {selectedService?.id === synthetic.id && (
                          <Check className="w-6 h-6 flex-shrink-0" style={{ color: stepCheckColor(cfgServices) }} />
                        )}
                      </div>
                    </div>
                  );
                })}
                {(rewardAchievement ? services.filter(s => (rewardAchievement.reward_service_ids || []).includes(s.id)) : services).map((service) => (
                  <div
                    key={service.id}
                    className={`p-4 border-2 rounded-lg cursor-pointer transition-all ${
                      selectedService?.id === service.id
                        ? "border-primary bg-primary/10"
                        : "border-primary/20 hover:border-primary/50"
                    } `}
                    style={itemCardStyles(cfgServices, "services", selectedService?.id === service.id)}

                    onClick={() => setSelectedService(service)}
                  >
                    <div className="flex justify-between items-start gap-3">
                      <div className="flex gap-3 flex-1 min-w-0">
                        {service.image_url && (
                          <img
                            src={service.image_url}
                            alt={service.name}
                            className="w-16 h-16 rounded-md object-cover flex-shrink-0"
                          />
                        )}
                        <div className="min-w-0">
                          <h3 style={itemTypo(cfgServices, "services", "title_typography", selectedService?.id === service.id)} className="font-semibold text-lg">{service.name}</h3>
                          <p style={itemTypo(cfgServices, "services", "description_typography", selectedService?.id === service.id)} className="text-muted-foreground text-sm mb-2">{service.description}</p>
                          <div className="flex gap-4 text-sm flex-wrap">
                            <div className="flex items-center gap-1">
                              <Clock className="w-4 h-4" />
                              {service.duration_minutes} min
                            </div>
                            <div className="flex items-center gap-1" style={itemTypo(cfgServices, "services", "price_typography", selectedService?.id === service.id)}>
                              <DollarSign className="w-4 h-4" />
                              R$ {(rewardAchievement ? effectivePrice : service.price).toFixed(2)}
                            </div>

                          </div>
                        </div>
                      </div>
                      {selectedService?.id === service.id && (
                        <Check className="w-6 h-6 flex-shrink-0" style={{ color: stepCheckColor(cfgServices) }} />
                      )}
                    </div>
                  </div>
                ))}
              </div>
              {selectedService && (
                <Button onClick={() => setStep(2)} className="w-full mt-4" style={stepBtnStyle(cfgServices.continue_button)}>
                  {cfgServices.continue_button?.typography?.text || 'Continuar'}
                </Button>
              )}
            </CardContent>
          </Card>
        );

      case 2:
        return (
          <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20 [&_.text-muted-foreground]:text-inherit [&_.text-muted-foreground]:opacity-70" style={stepContainerBase(cfgProfessional)}>
            <CardHeader>
              <CardTitle style={stepTitleStyle(cfgProfessional.title_typography, cfgProfessional)}>
                {cfgProfessional.title_typography?.text || 'Escolha o Profissional'}
              </CardTitle>
              <CardDescription style={stepTitleStyle(cfgProfessional.description_typography, cfgProfessional)}>
                {cfgProfessional.description_typography?.text || 'Selecione quem irá realizar o atendimento'}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid gap-4">
                {loadingEmployees ? (
                  <p className="text-center text-muted-foreground py-8">Carregando profissionais...</p>
                ) : employeesError ? (
                  <div className="text-center py-8">
                    <p className="text-muted-foreground">{employeesError}</p>
                    <Button variant="outline" className="mt-4" onClick={() => fetchEmployeesForService()}>Tentar de novo</Button>
                  </div>
                ) : employees.length === 0 ? (
                  <p className="text-center text-muted-foreground py-8">
                    Nenhum profissional disponível para este serviço.
                  </p>
                ) : (
                  employees.map((employee) => (
                    <div
                      key={employee.id}
                      style={itemCardStyles(cfgProfessional, "professionals", selectedEmployee?.id === employee.id)}

                      className={`p-4 border-2 rounded-lg cursor-pointer transition-all ${
                        selectedEmployee?.id === employee.id
                          ? "border-primary bg-primary/10"
                          : "border-primary/20 hover:border-primary/50"
                      }`}
                      onClick={() => setSelectedEmployee(employee)}
                    >
                      <div className="flex justify-between items-center">
                        <div className="flex items-center gap-3">
                          <div className="w-12 h-12 bg-primary/20 rounded-full flex items-center justify-center overflow-hidden" style={{ background: cfgProfessional.avatar_background_color || undefined, color: cfgProfessional.avatar_icon_color || undefined }}>
                            {employee.avatar_url ? (
                              <img src={employee.avatar_url} alt={employee.name} className="w-full h-full object-cover" />
                            ) : (
                              <User className="w-6 h-6" />
                            )}
                          </div>
                          <div>
                            <h3 style={itemTypo(cfgProfessional, "professionals", "title_typography", selectedEmployee?.id === employee.id)} className="font-semibold text-lg">{employee.name}</h3>
                          </div>
                        </div>
                        {selectedEmployee?.id === employee.id && (
                          <Check className="w-6 h-6" style={{ color: stepCheckColor(cfgProfessional) }} />
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="flex gap-2 mt-6">
                <Button variant="outline" onClick={() => {
                  setSelectedEmployee(null);
                  setAvailableDates([]);
                  setSelectedDate(undefined);
                  setAvailableTimes([]);
                  setSelectedTime("");
                  setStep(1);
                }} className="flex-1" style={stepBtnStyle(cfgProfessional.back_button)}>
                  {cfgProfessional.back_button?.typography?.text || 'Voltar'}
                </Button>
                {selectedEmployee && (
                  <Button onClick={() => setStep(3)} className="flex-1" style={stepBtnStyle(cfgProfessional.continue_button)}>
                    {cfgProfessional.continue_button?.typography?.text || 'Continuar'}
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        );

      case 3:
        return (
          <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20 [&_.text-muted-foreground]:text-inherit [&_.text-muted-foreground]:opacity-70" style={stepContainerBase(cfgCalendar)}>
            <CardHeader>
              <CardTitle style={stepTitleStyle(cfgCalendar.title_typography, cfgCalendar)}>
                {cfgCalendar.title_typography?.text || 'Escolha a Data'}
              </CardTitle>
              <CardDescription style={stepTitleStyle(cfgCalendar.description_typography, cfgCalendar)}>
                {cfgCalendar.description_typography?.text || 'Selecione uma data disponível'}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              <div>
                {availabilityReason !== 'booking_unavailable' && <Label className="text-base font-medium" style={sectionLabelStyle(cfgCalendar)}>Datas disponíveis</Label>}
                {isLoadingAvailability ? (
                  <div className="flex items-center justify-center py-8">
                    <div className={`${cfgCalendar.loading_animation === "none" ? "" : cfgCalendar.loading_animation === "pulse" ? "animate-pulse" : "animate-spin"} rounded-full h-8 w-8 border-b-2 border-primary`} style={{ borderBottomColor: cfgCalendar.spinner_color || undefined }}></div>
                    <span className="ml-3 text-muted-foreground">Buscando disponibilidade...</span>
                  </div>
                ) : availableDates.length === 0 ? (
                  <p className="text-center text-muted-foreground py-8">
                    {AVAILABILITY_REASON_LABELS[availabilityReason ?? 'no_slots'] ?? 'Nenhuma data disponível nos próximos 30 dias.'}
                  </p>
                ) : (
                  <div className="flex justify-center py-4">
                    <Calendar
                      mode="single"
                      selected={selectedDate}
                      onSelect={setSelectedDate}
                      locale={ptBR}
                      disabled={(date) => {
                        const today = new Date();
                        today.setHours(0, 0, 0, 0);
                        return date < today || !availableDates.some(availableDate =>
                          availableDate.toDateString() === date.toDateString()
                        );
                      }}
                      style={{ background: cfgCalendar.calendar_frame_background_color || undefined, border: `${cfgCalendar.calendar_frame_border_width ?? 2}px solid ${cfgCalendar.calendar_frame_border_color || "rgba(34,197,94,0.3)"}`, borderRadius: `${cfgCalendar.calendar_frame_border_radius ?? 12}px` }} className="rounded-xl border-2 border-primary/30 bg-black/5 p-4 md:p-6 shadow-lg [&_.rdp-months]:justify-center [&_table]:w-full [&_.rdp-cell]:h-12 [&_.rdp-cell]:w-12 md:[&_.rdp-cell]:h-14 md:[&_.rdp-cell]:w-14 [&_.rdp-head_cell]:w-12 md:[&_.rdp-head_cell]:w-14 [&_button]:h-11 [&_button]:w-11 md:[&_button]:h-12 md:[&_button]:w-12 [&_button]:text-base [&_.rdp-caption_label]:text-lg [&_.rdp-nav_button]:h-9 [&_.rdp-nav_button]:w-9"
                    />
                    <style>{`
                      .rdp-day_available:not(.rdp-day_selected) {
                        background-color: ${cfgCalendar.available_date_color || '#3b82f6'}20 !important;
                        color: ${cfgCalendar.available_date_text_color || cfgCalendar.available_date_color || '#3b82f6'} !important;
                      }
                      .rdp-day_today:not(.rdp-day_selected) {
                        box-shadow: inset 0 0 0 2px ${cfgCalendar.current_date_color || '#8b5cf6'} !important;
                        color: ${cfgCalendar.current_date_text_color || cfgCalendar.current_date_color || '#8b5cf6'} !important;
                        font-weight: 700;
                      }
                      .rdp-day_selected {
                        background-color: ${cfgCalendar.selected_date_color || cfgCalendar.current_date_color || '#22c55e'} !important;
                        color: ${cfgCalendar.selected_date_text_color || '#fff'} !important;
                      }
                      .rdp-day_unavailable, .rdp-day_disabled {
                        background-color: ${cfgCalendar.unavailable_date_color || '#cbd5e1'} !important;
                        color: ${cfgCalendar.unavailable_date_text_color || '#94a3b8'} !important;
                        opacity: 0.5;
                      }
                      .rdp-head_cell {
                        color: ${cfgCalendar.weekday_color || '#64748b'} !important;
                        font-weight: 600;
                      }
                      .rdp-caption_label {
                        color: ${cfgCalendar.calendar_header_color || '#1e293b'} !important;
                      }
                      .rdp-nav_button {
                        color: ${cfgCalendar.calendar_nav_button_color || '#3b82f6'} !important;
                      }
                    `}</style>
                  </div>
                )}
              </div>

              <div className="flex gap-2">
                <Button variant="outline" onClick={() => {
                  setSelectedEmployee(null);
                  setAvailableDates([]);
                  setSelectedDate(undefined);
                  setAvailableTimes([]);
                  setSelectedTime("");
                  setStep(2);
                }} className="flex-1" style={stepBtnStyle(cfgCalendar.back_button)}>
                  {cfgCalendar.back_button?.typography?.text || 'Voltar'}
                </Button>
                {selectedDate && (
                  <Button onClick={() => setStep(4)} className="flex-1" style={stepBtnStyle(cfgCalendar.continue_button)}>
                    {cfgCalendar.continue_button?.typography?.text || 'Continuar'}
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        );

      case 4:
        return (
          <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20 [&_.text-muted-foreground]:text-inherit [&_.text-muted-foreground]:opacity-70" style={stepContainerBase(cfgSlots)}>
            <CardHeader>
              <CardTitle style={stepTitleStyle(cfgSlots.title_typography, cfgSlots)}>
                {cfgSlots.title_typography?.text || 'Escolha o Horário'}
              </CardTitle>
              <CardDescription style={stepTitleStyle(cfgSlots.description_typography, cfgSlots)}>
                {cfgSlots.description_typography?.text || 'Selecione um horário disponível'}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              {isLoadingAvailability ? (
                <div className="flex items-center justify-center py-8">
                  <div className={`${cfgSlots.loading_animation === "none" ? "" : cfgSlots.loading_animation === "pulse" ? "animate-pulse" : "animate-spin"} rounded-full h-8 w-8 border-b-2 border-primary`} style={{ borderBottomColor: cfgSlots.spinner_color || undefined }}></div>
                  <span className="ml-3 text-muted-foreground">Buscando horários...</span>
                </div>
              ) : availableTimes.length === 0 ? (
                <p className="text-center text-muted-foreground py-8">
                  {AVAILABILITY_REASON_LABELS[availabilityReason ?? 'no_slots'] ?? 'Nenhum horário disponível para esta data.'}
                </p>

              ) : (
                <div>
                  <Label className="text-base font-medium" style={sectionLabelStyle(cfgSlots)}>Horários disponíveis</Label>
                  <div className="grid grid-cols-4 gap-2 mt-2" style={{ fontFamily: customStyles["--font-family"] }}>
                    {availableTimes.map((time) => {
                      const isSelected = selectedTime === time;
                      return (
                        <Button
                          key={time}
                          variant={isSelected ? "default" : "outline"}
                          size="sm"
                          onClick={() => setSelectedTime(time)}
                          style={{
                            ...getTypographyStyles(cfgSlots.slot_typography, customization?.body),
                            borderRadius: cfgSlots.slot_border_radius != null ? `${cfgSlots.slot_border_radius}px` : '8px',
                            border: `${cfgSlots.slot_border_width ?? 1}px solid ${isSelected ? (cfgSlots.slot_selected_color || '#3b82f6') : (cfgSlots.slot_border_color || '#e2e8f0')}`,
                            background: isSelected ? (cfgSlots.slot_selected_color || '#3b82f6') : (cfgSlots.slot_background_color || customStyles["--cards-background"] || '#ffffff'),
                            color: isSelected ? (cfgSlots.slot_selected_text_color || readableOn(cfgSlots.slot_selected_color || '#3b82f6', '#ffffff')) : (cfgSlots.slot_text_color || readableOn(cfgSlots.slot_background_color || customStyles["--cards-background"] || '#ffffff', customStyles["--font-color"])),
                            fontFamily: cfgSlots.slot_typography?.family || customStyles["--font-family"],
                          }}
                        >
                          {time}
                        </Button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="flex gap-2">
                <Button variant="outline" onClick={() => {
                  setSelectedTime("");
                  setAvailableTimes([]);
                  setStep(3);
                }} className="flex-1" style={stepBtnStyle(cfgSlots.back_button)}>
                  {cfgSlots.back_button?.typography?.text || 'Voltar'}
                </Button>
                {selectedTime && (
                  <Button onClick={() => setStep(5)} className="flex-1" style={stepBtnStyle(cfgSlots.continue_button)}>
                    {cfgSlots.continue_button?.typography?.text || 'Continuar'}
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        );

      case 5:
        if (user && client) {
          return (
            <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20 [&_.text-muted-foreground]:text-inherit [&_.text-muted-foreground]:opacity-70" style={stepContainerBase(cfgLogin)}>
              <CardHeader>
                <CardTitle style={stepTitleStyle(cfgLogin.title_typography, cfgLogin)}>
                  {cfgLogin.title_typography?.text || 'Confirmação dos Dados'}
                </CardTitle>
                <CardDescription style={stepTitleStyle(cfgLogin.description_typography, cfgLogin)}>
                  {cfgLogin.description_typography?.text || 'Confirme seus dados para o agendamento'}
                </CardDescription>
              </CardHeader>
              <CardContent >
                {cfgLogin.input_placeholder_color && <style>{`#booking-coupon::placeholder,#notes::placeholder{color:${cfgLogin.input_placeholder_color} !important;opacity:1}`}</style>}
                <div className="space-y-4">
                  <div className="bg-black/5 p-4 rounded-lg space-y-2" style={summaryStyles(cfgLogin)}>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground" style={summaryLabel(cfgLogin)}>Serviço:</span>
                      <span className="font-medium" style={summaryValue(cfgLogin)}>{selectedService?.name}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground" style={summaryLabel(cfgLogin)}>Profissional:</span>
                      <span className="font-medium" style={summaryValue(cfgLogin)}>{selectedEmployee?.name}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground" style={summaryLabel(cfgLogin)}>Data:</span>
                      <span className="font-medium" style={summaryValue(cfgLogin)}>
                        {selectedDate && format(selectedDate, "dd/MM/yyyy", { locale: ptBR })}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground" style={summaryLabel(cfgLogin)}>Horário:</span>
                      <span className="font-medium" style={summaryValue(cfgLogin)}>{selectedTime}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground" style={summaryLabel(cfgLogin)}>Duração:</span>
                      <span className="font-medium" style={summaryValue(cfgLogin)}>{selectedService?.duration_minutes} min</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground" style={summaryLabel(cfgLogin)}>Valor:</span>
                      <span className="font-medium" style={summaryValue(cfgLogin)}>
                        {rewardAchievement
                          ? (effectivePrice === 0 ? 'Grátis — Brinde' : 'R$ ' + effectivePrice.toFixed(2) + ' — Valor do brinde')
                          : 'R$ ' + Number(selectedService?.price ?? 0).toFixed(2)}
                      </span>
                    </div>
                    {couponPreview && (
                      <>
                        <div className="flex justify-between text-sm text-emerald-600" style={{ color: cfgLogin.discount_color || undefined }}>
                          <span>Cupom {couponPreview.code}:</span>
                          <span>− R$ {Number(couponPreview.discount_amount).toFixed(2)}</span>
                        </div>
                        <div className="flex justify-between font-semibold">
                          <span>Total no pagamento online:</span>
                          <span>R$ {Number(couponPreview.discounted_amount).toFixed(2)}</span>
                        </div>
                      </>
                    )}
                  </div>

                  {!rewardAchievement && paymentSettings.enabled && !paymentDialog.hasPayment && (
                    <div className="rounded-lg border p-3 space-y-2" style={{ borderColor: cfgLogin.input_border_color || undefined, borderRadius: cfgLogin.input_border_radius != null ? `${cfgLogin.input_border_radius}px` : undefined }}>
                      <Label htmlFor="booking-coupon" style={inputLabelStyle(cfgLogin)}>Cupom promocional (pagamento online)</Label>
                      <div className="flex gap-2">
                        <Input
                          id="booking-coupon"
                          value={couponCode}
                          onChange={(e) => { setCouponCode(e.target.value.toUpperCase()); setCouponPreview(null); }}
                          placeholder="Digite seu cupom"
                          style={inputStyles(cfgLogin)}
                          maxLength={64}
                          disabled={isApplyingCoupon || Boolean(couponPreview)}
                        />
                        {couponPreview ? (
                          <Button type="button" variant="outline" style={stepBtnStyle(cfgLogin.coupon_button)} onClick={() => { setCouponPreview(null); setCouponCode(""); }}>Remover</Button>
                        ) : (
                          <Button type="button" variant="outline" style={stepBtnStyle(cfgLogin.coupon_button)} onClick={applyBookingCoupon} disabled={isApplyingCoupon || !couponCode.trim()}>
                            {isApplyingCoupon ? "Validando..." : "Aplicar"}
                          </Button>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground" style={{ color: cfgLogin.hint_color || undefined }}>O desconto é aplicado somente ao pagamento online. Um cupom por agendamento.</p>
                    </div>
                  )}

                  <div className="space-y-2">
                    <Label htmlFor="notes" style={inputLabelStyle(cfgLogin)}>Observações (opcional)</Label>
                    <Textarea
                      id="notes"
                      name="notes"
                      value={formData.notes}
                      onChange={handleInputChange}
                      placeholder="Alguma observação especial?"
                      style={inputStyles(cfgLogin)}
                      rows={3}
                    />
                  </div>
                </div>

                <div className="mt-6">
                  <PolicyAcceptance checked={acceptedCompanyPolicies} onChange={setAcceptedCompanyPolicies} audience="cliente" slug={slug} />
                </div>
                <div className="flex gap-2 mt-6">
                  <Button variant="outline" onClick={() => { setSelectedTime(""); setStep(4); }} className="flex-1" style={stepBtnStyle(cfgLogin.back_button)}>
                    {cfgLogin.back_button?.typography?.text || 'Voltar'}
                  </Button>
                  <Button
                    onClick={() => {
                      if (paymentDialog.hasPayment && !paymentDialog.wasPaid) {
                        setPaymentDialog(prev => ({ ...prev, open: true }));
                        return;
                      }
                      handleBookingSubmit();
                    }}
                    disabled={isLoading}
                    className="flex-1"
                    style={stepBtnStyle(cfgLogin.continue_button)}
                  >
                    {isLoading
                      ? (cfgLogin.continue_button?.typography?.text || 'Aguarde...')
                      : paymentDialog.hasPayment && !paymentDialog.wasPaid
                        ? 'Continuar pagamento'
                        : (cfgLogin.continue_button?.typography?.text || 'Confirmar Agendamento')}
                  </Button>
                </div>
              </CardContent>
            </Card>
          );
        } else {
          return (
            <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20 [&_.text-muted-foreground]:text-inherit [&_.text-muted-foreground]:opacity-70" style={stepContainerBase(cfgLogin)}>
              <CardHeader className="text-center">
                <CardTitle style={stepTitleStyle(cfgLogin.title_typography, cfgLogin)}>
                  {cfgLogin.title_typography?.text || 'Acesso Necessário'}
                </CardTitle>
                <CardDescription style={stepTitleStyle(cfgLogin.description_typography, cfgLogin)}>
                  {cfgLogin.description_typography?.text || 'Para continuar com o agendamento, faça login ou crie sua conta'}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="text-center space-y-4">
                  <p className="text-sm text-muted-foreground">Com sua conta você poderá:</p>
                  <ul className="text-sm text-muted-foreground space-y-1 text-left">
                    <li>• Acompanhar seus agendamentos</li>
                    <li>• Gerenciar seus dados</li>
                    <li>• Receber lembretes por email</li>
                    <li>• Histórico de serviços</li>
                  </ul>
                </div>
                <div className="space-y-3">
                  <Button className="w-full" style={stepBtnStyle(cfgLogin.continue_button)} onClick={() => {
                    const bookingState = {
                      serviceId: selectedService?.id,
                      service: selectedService,
                      employeeId: selectedEmployee?.id,
                      employee: selectedEmployee,
                      date: selectedDate?.toISOString(),
                      time: selectedTime,
                      formData,
                      resumeStep: 5,
                    };
                    sessionStorage.setItem('pendingBooking', JSON.stringify(bookingState));
                    navigate(`/${slug}/entrar?returnTo=agendar`);
                  }}>
                    {cfgLogin.continue_button?.typography?.text || 'Já tenho conta - Entrar'}
                  </Button>
                  <Button className="w-full" style={stepBtnStyle(cfgLogin.secondary_button)} onClick={() => {
                    const bookingState = {
                      serviceId: selectedService?.id,
                      service: selectedService,
                      employeeId: selectedEmployee?.id,
                      employee: selectedEmployee,
                      date: selectedDate?.toISOString(),
                      time: selectedTime,
                      formData,
                      resumeStep: 5,
                    };
                    sessionStorage.setItem('pendingBooking', JSON.stringify(bookingState));
                    navigate(`/${slug}/cadastro?returnTo=agendar`);
                  }}>
                    {cfgLogin.secondary_button?.typography?.text || 'Criar nova conta'}
                  </Button>
                </div>
                <div className="flex gap-2 mt-6">
                  <Button variant="ghost" onClick={() => { setSelectedTime(""); setStep(4); }} className="flex-1" style={stepBtnStyle(cfgLogin.back_button)}>
                    {cfgLogin.back_button?.typography?.text || 'Voltar'}
                  </Button>
                </div>
              </CardContent>
            </Card>
          );
        }

      case 6:
        return (
          <Card className="card-glow bg-card/50 backdrop-blur-sm border-primary/20 [&_.text-muted-foreground]:text-inherit [&_.text-muted-foreground]:opacity-70" style={stepContainerBase(cfgConfirm)}>
            <CardHeader className="text-center">
              <div className="w-16 h-16 bg-green-500/20 rounded-full flex items-center justify-center mx-auto mb-4"
                style={{ background: cfgConfirm.success_icon_background_color || undefined, animation: cfgConfirm.success_animation === 'none' ? undefined : cfgConfirm.success_animation === 'pulse' ? 'stepSuccessPulse 1.2s ease-in-out infinite' : 'stepSuccessPop .45s ease both' }}>
                <Check className="w-8 h-8 text-green-500" style={{ color: cfgConfirm.success_icon_color || undefined, animation: cfgConfirm.success_animation === 'draw' ? 'stepSuccessDraw .6s ease both' : undefined }} />
              </div>
              <style>{`@keyframes stepSuccessPop{0%{transform:scale(.4);opacity:0}70%{transform:scale(1.12)}100%{transform:scale(1);opacity:1}}@keyframes stepSuccessPulse{0%,100%{transform:scale(1)}50%{transform:scale(1.1)}}@keyframes stepSuccessDraw{0%{clip-path:inset(0 100% 0 0)}100%{clip-path:inset(0 0 0 0)}}@media (prefers-reduced-motion: reduce){.card-glow *{animation:none !important}}`}</style>
              <CardTitle style={stepTitleStyle(cfgConfirm.title_typography, cfgConfirm)}>
                {cfgConfirm.title_typography?.text || 'Agendamento Confirmado!'}
              </CardTitle>
              <CardDescription style={stepTitleStyle(cfgConfirm.description_typography, cfgConfirm)}>
                {cfgConfirm.description_typography?.text || 'Seu agendamento foi registrado com sucesso'}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="bg-black/5 p-4 rounded-lg space-y-2" style={summaryStyles(cfgConfirm)}>
                <div className="flex justify-between">
                  <span className="text-muted-foreground" style={summaryLabel(cfgConfirm)}>Serviço:</span>
                  <span className="font-medium" style={summaryValue(cfgConfirm)}>{selectedService?.name}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground" style={summaryLabel(cfgConfirm)}>Profissional:</span>
                  <span className="font-medium" style={summaryValue(cfgConfirm)}>{selectedEmployee?.name}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground" style={summaryLabel(cfgConfirm)}>Data:</span>
                  <span className="font-medium" style={summaryValue(cfgConfirm)}>
                    {selectedDate && format(selectedDate, "dd/MM/yyyy", { locale: ptBR })}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground" style={summaryLabel(cfgConfirm)}>Horário:</span>
                  <span className="font-medium" style={summaryValue(cfgConfirm)}>{selectedTime}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground" style={summaryLabel(cfgConfirm)}>Duração:</span>
                  <span className="font-medium" style={summaryValue(cfgConfirm)}>{selectedService?.duration_minutes} min</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground" style={summaryLabel(cfgConfirm)}>{(paymentDialog.couponCode || couponPreview?.code) ? "Valor original:" : "Valor:"}</span>
                  <span className="font-medium" style={summaryValue(cfgConfirm)}>
                    {rewardAchievement
                      ? (effectivePrice === 0 ? 'Grátis — Brinde' : 'R$ ' + effectivePrice.toFixed(2) + ' — Valor do brinde')
                      : 'R$ ' + Number(paymentDialog.originalAmount ?? selectedService?.price ?? effectivePrice).toFixed(2)}
                  </span>
                </div>
                {((paymentDialog.couponCode || couponPreview?.code) && !rewardAchievement) && (
                  <>
                    <div className="flex justify-between text-sm text-emerald-600" style={{ color: cfgConfirm.discount_color || undefined }}>
                      <span>Desconto do cupom ({paymentDialog.couponCode || couponPreview?.code}):</span>
                      <span>− R$ {Number(paymentDialog.discountAmount ?? couponPreview?.discount_amount ?? 0).toFixed(2)}</span>
                    </div>
                    <div className="flex justify-between font-semibold">
                      <span>Total pago:</span>
                      <span>R$ {Number(paymentDialog.amount ?? couponPreview?.discounted_amount ?? effectivePrice).toFixed(2)}</span>
                    </div>
                  </>
                )}
              </div>

              {attendanceCode ? (
                <div className="rounded-lg border border-primary/40 bg-primary/5 p-4 text-center space-y-1" style={{ background: cfgConfirm.password_card_background_color || undefined, borderColor: cfgConfirm.password_card_border_color || undefined, borderRadius: cfgConfirm.password_card_border_radius != null ? `${cfgConfirm.password_card_border_radius}px` : undefined }}>
                  <p className="text-sm text-muted-foreground" style={{ color: cfgConfirm.password_label_color || undefined }}>
                    Sua senha de atendimento
                  </p>
                  <p className="text-4xl font-bold tracking-[0.3em]" style={{ color: cfgConfirm.password_text_color || undefined }} aria-label={`Senha de atendimento ${attendanceCode.split("").join(" ")}`}>
                    {attendanceCode}
                  </p>
                  <p className="text-sm text-muted-foreground" style={{ color: cfgConfirm.password_hint_color || undefined }}>
                    Informe esta senha na chegada e na saída. Ela também foi
                    enviada para o seu e-mail e WhatsApp, quando disponíveis.
                    Sem a senha, a equipe localiza você pelo nome ou CPF.
                  </p>
                </div>
              ) : (
                <div className="rounded-lg border border-primary/20 p-4 text-center">
                  <p className="text-sm text-muted-foreground">
                    Na chegada, informe seu nome ou CPF para a equipe
                    localizar o agendamento.
                  </p>
                </div>
              )}

              <div className="text-center space-y-2">
                <p className="text-sm text-muted-foreground">
                  {rewardAchievement && effectivePrice === 0
                    ? "Seu brinde foi resgatado e o agendamento foi confirmado automaticamente."
                    : "Você receberá um e-mail de confirmação em breve."}
                </p>
                <Badge
                  variant="default"
                  className="bg-green-500 hover:bg-green-600"
                  style={{ background: cfgConfirm.badge_background_color || undefined, color: cfgConfirm.badge_text_color || undefined }}
                >
                  {rewardAchievement && effectivePrice === 0
                    ? "Brinde resgatado • Agendamento confirmado"
                    : isPaid
                      ? "Pago"
                      : paymentSettings.enabled
                        ? "Aguardando pagamento"
                        : "Aguardando confirmação"}
                </Badge>
              </div>

              {!(rewardAchievement && effectivePrice === 0) &&
                paymentSettings.enabled && createdBookingId && !isPaid && (
                <Button
                  onClick={openPaymentDialog}
                  className="w-full"
                  variant="neon"
                  style={cfgConfirm.pay_now_button ? stepBtnStyle(cfgConfirm.pay_now_button) : undefined}
                >
                  <CreditCard className="w-4 h-4 mr-2" />
                  {paymentDialog.openedOnce ? "Continuar Pagamento" : "Pagar agora"}
                </Button>
              )}

              <Button
                onClick={() => navigate(`/${slug}`)}
                className="w-full"
                variant={paymentSettings.enabled && createdBookingId && !paymentDialog.wasPaid ? "outline" : "neon"}
                style={cfgConfirm.home_button ? stepBtnStyle(cfgConfirm.home_button) : undefined}
              >
                Voltar ao Início
              </Button>
            </CardContent>
          </Card>
        );

      default:
        return null;
    }
  };

  if (!company) {
    return <div className="min-h-screen flex items-center justify-center">Carregando...</div>;
  }

  let logoSrc = customStyles.logoUrl;
  if (!logoSrc && customization?.logo_upload_path) {
    logoSrc = supabase.storage
      .from('company-logos')
      .getPublicUrl(customization.logo_upload_path).data.publicUrl;
  }

  // Dados necessários para criar o booking no callback do dialog
  const buildBookingData = (clientId: string) => {
    const isCombo = selectedService?.id?.startsWith?.('combo:');
    const bookingDate = format(selectedDate!, 'yyyy-MM-dd');
    const [shStr, smStr] = (selectedTime || '00:00').split(':');
    const sh = Number(shStr) || 0;
    const sm = Number(smStr) || 0;
    const duration = Number(selectedService?.duration_minutes) || 30;
    const normalizedSelectedTime = `${String(sh).padStart(2,'0')}:${String(sm).padStart(2,'0')}`;
    const startISO = `${bookingDate}T${normalizedSelectedTime}:00-03:00`;
    const endISO = new Date(new Date(startISO).getTime() + duration * 60000).toISOString();
    return {
      company_id: company!.id,
      employee_id: selectedEmployee!.id,
      service_id: isCombo ? null : selectedService!.id,
      combo_id: isCombo ? selectedService!.id.replace('combo:', '') : null,
      booking_time: `${normalizedSelectedTime}:00`,
      start_time: startISO,
      end_time: endISO,
      booking_date: bookingDate,
      duration_minutes: duration,
      price: effectivePrice,
      notes: formData.notes,
      client_id: clientId,
      availability_service_id: isCombo
        ? (combos.find((combo: any) => combo.id === selectedService?.id?.replace('combo:', ''))?.items?.[0]?.service_id ?? null)
        : selectedService?.id ?? null,
      created_source: 'landingpage',
      booking_status: 'pending',
    };
  };

  if (bookingGate !== 'allowed') {
    return (
      <div className="min-h-screen bg-gradient-hero flex items-center justify-center px-4">
        <Card className="max-w-md w-full">
          <CardHeader>
            <CardTitle>{company?.name || 'Agendamento Online'}</CardTitle>
            <CardDescription>
              {bookingGate === 'checking' ? 'Verificando disponibilidade...' : BOOKING_UNAVAILABLE_MESSAGE}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button variant="outline" onClick={() => navigate(`/${slug}`)}>
              <ArrowLeft className="w-4 h-4 mr-2" /> Voltar
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-hero" style={{ background: customization?.body?.background_color || undefined }}>
      <header className="border-b border-primary/20 bg-card/30 backdrop-blur-sm">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-4">
              {logoSrc && (
                <img src={logoSrc} alt={company.name} className="w-12 h-12 object-contain border-2 border-blue-600" />
              )}
              <div>
                <h1 className="text-xl font-bold">{company.name}</h1>
                <p className="text-sm text-muted-foreground">Agendamento Online</p>
              </div>
            </div>
            <Button variant="ghost" onClick={() => navigate(`/${slug}`)}>
              <ArrowLeft className="w-4 h-4 mr-2" />
              Voltar
            </Button>
          </div>
        </div>
      </header>

      <div className="max-w-2xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {renderStep()}
      </div>

      {company && (
        <BookingPaymentDialog
          key={paymentDialog.sessionKey ?? "payment-dialog"}
          open={paymentDialog.open}
          onClose={() => {
            setPaymentDialog(prev => ({
              ...prev,
              open: false,
            }));
          }}
          bookingId={paymentDialog.bookingId}
          companyId={company.id}
          amount={
            paymentDialog.amount ?? effectivePrice
          }
          payerInitial={{
            name:
              client?.name ||
              formData.client_name,
            email:
              client?.email ||
              formData.client_email,
            phone:
              client?.phone ||
              formData.client_phone,
            cpf_cnpj:
              client?.cpf,
          }}
          allowPayLater={
            Boolean(paymentDialog.allowLater) && !couponPreview
          }
          couponCode={couponPreview?.code || null}
          theme={cfgPayment}
        
          /*
           * IMPORTANTE:
           * No pagamento online, o booking ainda não existe.
           * Enviamos os dados necessários para que o
           * booking-payment possa ser criado sem booking_id.
           */
          bookingData={paymentDialog.bookingData}
        
          onBookingUnavailable={() => {
            setPaymentDialog(prev => ({ ...prev, open: false, hasPayment: false }));
            setAvailableDates([]); setAvailableTimes([]); setSelectedTime("");
            setAvailabilityReason('booking_unavailable'); setBookingGate('blocked');
          }}
          onSlotUnavailable={() => {
            setPaymentDialog(prev => ({ ...prev, open: false, hasPayment: false }));
            setSelectedTime("");
            setStep(4);
            fetchAvailableTimes();
          }}

          onPaymentCreated={() => {
            setPaymentDialog(prev => ({
              ...prev,
              hasPayment: true,
              openedOnce: true,
            }));
          }}

          onPayLater={async () => {
            // O cliente final não grava diretamente em bookings porque a RLS
            // administrativa exige bookings.create. A RPC valida a sessão,
            // o vínculo do cliente com a empresa e cria pending/local.
            let clientId = paymentDialog._clientId;

            if (!clientId) {
              const { data: cd, error: clientError } = await supabase
                .from("clients")
                .upsert(
                  [{
                    company_id: company.id,
                    name: formData.client_name,
                    email: formData.client_email,
                    phone: formData.client_phone,
                  }],
                  { onConflict: "company_id,email" }
                )
                .select()
                .single();

              if (clientError) {
                toast({
                  title: "Erro",
                  description: clientError.message || "Não foi possível identificar o cliente.",
                  variant: "destructive",
                });
                return;
              }

              clientId = cd?.id;
            }

            if (!clientId) {
              toast({
                title: "Erro",
                description: "Não foi possível identificar o cliente.",
                variant: "destructive",
              });
              return;
            }

            const bookingData = buildBookingData(clientId);

            const { data: newId, error: bookingError } = await supabase.rpc(
              "create_local_booking",
              {
                p_company_id: bookingData.company_id,
                p_employee_id: bookingData.employee_id,
                p_service_id: bookingData.service_id,
                p_combo_id: bookingData.combo_id,
                p_client_id: bookingData.client_id,
                p_booking_date: bookingData.booking_date,
                p_booking_time: bookingData.booking_time,
                p_start_time: bookingData.start_time,
                p_end_time: bookingData.end_time,
                p_duration_minutes: bookingData.duration_minutes,
                p_price: bookingData.price,
                p_notes: bookingData.notes || "",
              }
            );

            if (bookingError || !newId) {
              console.error("[LOCAL_BOOKING] Falha ao criar agendamento:", bookingError);
              toast({
                title: "Erro",
                description:
                  bookingError?.message ||
                  "Não foi possível registrar o agendamento.",
                variant: "destructive",
              });
              return;
            }

            if (rewardAchievementId) {
              const { data: redeemed, error: redeemError } =
                await supabase.rpc("redeem_client_reward", {
                  p_achievement_id: rewardAchievementId,
                  p_booking_id: newId,
                });

              if (redeemError || !redeemed) {
                console.error(
                  "[REWARD] Falha ao marcar brinde como resgatado:",
                  redeemError
                );
              }
            }

            setCreatedBookingId(newId); recordPolicyAcceptance(newId);

            // Persiste um snapshot completo. O booking já existe, então
            // "Pagar agora" não deve depender de reconstruir dados do step atual.
            setPaymentDialog(prev => ({
              ...prev,
              _clientId: clientId,
              bookingData,
            }));

            // O booking já foi criado neste fluxo. O cliente recebe apenas
            // "pendente" aqui; "booking_created" pertence ao momento da criação
            // inicial e não deve ser reenviado quando ele optar por pagar depois.
            const payLaterCode = await issueAttendanceCode(newId);
            supabase.functions
              .invoke("notify-booking-event", {
                body: {
                  booking_id: newId,
                  event_key: "booking_pending",
                  attendance_code: payLaterCode,
                },
              })
              .catch((e: any) =>
                console.warn("[notify-booking-event] booking_pending failed:", e)
              );
            sendAttendanceCodeEmail(newId, payLaterCode);

            setPaymentDialog(prev => ({
              ...prev,
              open: false,
              wasPaid: false,
            }));

            setStep(6);

            toast({
              title: "Agendamento registrado!",
              description:
                "Seu agendamento ficou pendente de confirmação pela empresa. Você pagará no local do atendimento.",
            });
          }}

          onPaid={async (
            paymentId,
            holdId
          ) => {
            // Se o cliente já tinha escolhido "Pagar no local", o booking pending
            // já existe e é ele que ocupa o slot. Não tentamos convertê-lo via hold.
            if (paymentDialog.bookingId) {
              const { data: paidBookingId, error: existingBookingError } = await supabase.rpc(
                "confirm_existing_booking_payment",
                {
                  p_booking_id: paymentDialog.bookingId,
                  p_payment_id: paymentId,
                }
              );

              if (existingBookingError || !paidBookingId) {
                console.error(
                  "[ONLINE_PAYMENT_EXISTING_BOOKING] Falha ao confirmar pagamento:",
                  existingBookingError
                );
                toast({
                  title: "Pagamento recebido, mas não foi possível concluir o agendamento",
                  description:
                    "Não pague de novo: tente concluir novamente em instantes ou fale com a empresa.",
                  variant: "destructive",
                });
                return false;
              }

              setCreatedBookingId(paidBookingId); recordPolicyAcceptance(paidBookingId);
              setPaymentDialog(prev => ({
                ...prev,
                open: false,
                wasPaid: true,
                paymentId,
                bookingId: paidBookingId,
              }));
              setStep(6);

              // O RPC acima já confirmou o pagamento e o agendamento.
              // Enviamos os dois eventos em sequência para garantir a ordem:
              // pagamento recebido -> agendamento confirmado.
              const existingCode = await issueAttendanceCode(paidBookingId);
              sendAttendanceCodeEmail(paidBookingId, existingCode);
              try {
                await supabase.functions.invoke("notify-booking-event", {
                  body: {
                    booking_id: paidBookingId,
                    event_key: "payment_confirmed",
                  },
                });

                await supabase.functions.invoke("notify-booking-event", {
                  body: {
                    booking_id: paidBookingId,
                    event_key: "booking_confirmed",
                    attendance_code: existingCode,
                  },
                });
              } catch (e: any) {
                console.warn(
                  "[notify-booking-event] existing booking notification failed:",
                  e
                );
              }

              toast({
                title: "Pagamento confirmado!",
                description: "Seu agendamento foi validado.",
              });
              return true;
            }

            let clientId =
              paymentDialog._clientId;
        
            if (!clientId) {
              const { data: cd } =
                await supabase
                  .from("clients")
                  .upsert(
                    [
                      {
                        company_id:
                          company.id,
                        name:
                          formData.client_name,
                        email:
                          formData.client_email,
                        phone:
                          formData.client_phone,
                      },
                    ],
                    {
                      onConflict:
                        "company_id,email",
                    }
                  )
                  .select()
                  .single();
        
              clientId = cd?.id;
            }
        
            if (!holdId) {
              toast({
                title: "Horário não reservado",
                description: "Não foi possível validar a reserva temporária deste horário. Escolha o horário novamente.",
                variant: "destructive",
              });
              setPaymentDialog(prev => ({ ...prev, open: false }));
              setStep(4);
              return false;
            }

            // O pagamento confirmado só vira agendamento quando o banco
            // valida atomicamente o hold do cliente.
            const { data: newId, error: confirmError } = await supabase.rpc(
              "confirm_online_booking_payment",
              {
                p_hold_id: holdId,
                p_payment_id: paymentId,
              }
            );

            if (confirmError || !newId) {
              const detail = String((confirmError as any)?.details || "");
              const expired = detail.includes("hold_expired");
              const raw = `${detail} ${String((confirmError as any)?.message || "")}`.toLowerCase();
              const unavailable = /assinatura|plano|limite|suspens|subscription|plan_limit|booking_unavailable/.test(raw);
              // Nunca mostrar erro cru (enum/SQL/inglês) ao cliente.
              const rawMessage = String((confirmError as any)?.message || "").trim();
              const knownPt = /^(Sessão|Reserva|Esta reserva|Pagamento|O tempo|Agendamento|Este agendamento)/.test(rawMessage);
              const message = unavailable
                ? BOOKING_UNAVAILABLE_MESSAGE
                : expired
                ? "O tempo para concluir a reserva acabou. O horário foi liberado. Escolha outro horário."
                : knownPt ? rawMessage
                : "Pagamento recebido, mas não foi possível concluir o agendamento agora. Não pague de novo: tente concluir novamente em instantes ou fale com a empresa.";
              console.error("[ONLINE_PAYMENT] confirm failed:", confirmError);
              toast({
                title: "Não foi possível confirmar o agendamento",
                description: message,
                variant: "destructive",
              });
              // Pagamento já confirmado: NÃO liberar o hold nem voltar aos
              // horários — mantém a confirmação para concluir sem pagar de novo.
              setPaymentDialog(prev => ({ ...prev, open: !unavailable && !expired, hasPayment: true, openedOnce: true, paymentId }));
              if (unavailable) {
                setAvailableDates([]); setAvailableTimes([]); setSelectedTime("");
                setAvailabilityReason('booking_unavailable'); setBookingGate('blocked');
              } else if (expired) {
                setStep(4); setSelectedTime(""); await fetchAvailableTimes();
              }
              return false;
            }

            if (rewardAchievementId) {
              const { data: redeemed, error: redeemError } = await supabase.rpc('redeem_client_reward', { p_achievement_id: rewardAchievementId, p_booking_id: newId });
              if (redeemError || !redeemed) console.error('[REWARD] Falha ao marcar brinde como resgatado:', redeemError);
            }
        
            setCreatedBookingId(newId); recordPolicyAcceptance(newId);
        
            const paidCode = await issueAttendanceCode(newId);
            sendAttendanceCodeEmail(newId, paidCode);
            supabase.functions
              .invoke("notify-booking-event", {
                body: { booking_id: newId, event_key: "payment_confirmed" },
              });
            
            supabase.functions
              .invoke("notify-booking-event", {
                body: {
                  booking_id: newId,
                  event_key: "booking_confirmed",
                  attendance_code: paidCode,
                },
              })
              .catch((e: any) =>
                console.warn("[notify-booking-event] booking_confirmed failed:", e)
              )
              .catch(
                (e: any) =>
                  console.warn(
                    "[notify-booking-event] failed:",
                    e
                  )
              );
        
            setPaymentDialog(
              prev => ({
                ...prev,
                open: false,
                wasPaid: true,
                paymentId,
                bookingId:
                  newId,
              })
            );
        
            setStep(6);
        
            toast({
              title:
                "Pagamento confirmado!",
              description:
                "Seu agendamento foi validado.",
            });
            return true;
          }}
        />
      )}
    </div>
  );
}
