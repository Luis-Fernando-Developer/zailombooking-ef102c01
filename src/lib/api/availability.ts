import { supabase } from "@/lib/supabaseClient";
import { bookableWindow } from "@/lib/bookableWindow";

export { bookableWindow };

export interface GetAvailabilityParams {
  company_id: string;
  service_id: string;
  employee_id: string;
  date: string;
  ignore_min_advance?: boolean;
}

interface AvailabilityResult {
  slots: string[];
  reason: string | null;
  error?: string;
}

interface AvailabilityRow {
  slot: string | null;
  reason: string | null;
}

const normalizeSlots = (rows: AvailabilityRow[] | null | undefined): AvailabilityResult => {
  const normalizedRows = rows ?? [];
  const slots = normalizedRows
    .filter((row) => row.slot)
    .map((row) => String(row.slot).substring(0, 5));

  return {
    slots,
    reason: slots.length === 0 ? normalizedRows[0]?.reason ?? 'no_slots' : null,
  };
};

const callAvailabilityRpc = async ({
  company_id,
  service_id,
  employee_id,
  date,
  ignore_min_advance,
}: GetAvailabilityParams): Promise<AvailabilityResult> => {
  const rpcParams = {
    p_company: company_id,
    p_employee: employee_id,
    p_service: service_id,
    p_date: date,
    ...(ignore_min_advance ? { p_ignore_min_advance: true } : {}),
  };

  const { data, error } = await supabase.rpc('get_available_slots', {
    ...rpcParams,
  });

  if (error) {
    console.error('Error calling get_available_slots RPC:', error);
    return { slots: [], reason: 'rpc_error', error: error.message };
  }

  return normalizeSlots(data as AvailabilityRow[] | null);
};

export const BOOKING_UNAVAILABLE_MESSAGE = 'Esta empresa não está realizando agendamentos online no momento.';

// Fail-closed: erro/ausência do gate nunca libera datas nem horários,
// e o cliente nunca vê motivo interno (plano/limite/assinatura).
export const checkPublicBookingGate = async (company_id: string): Promise<boolean> => {
  try {
    const { data, error } = await supabase.rpc('public_booking_gate', { _company_id: company_id });
    return !error && data?.allowed === true;
  } catch { return false; }
};

export const getAvailability = async (params: { data: GetAvailabilityParams }) => {
  const { company_id, service_id, employee_id, date, ignore_min_advance } = params.data;

  try {
    if (!(await checkPublicBookingGate(company_id))) {
      return { slots: [], reason: 'booking_unavailable', error: BOOKING_UNAVAILABLE_MESSAGE };
    }
    const rpcResult = await callAvailabilityRpc({
      company_id,
      service_id,
      employee_id,
      date,
      ignore_min_advance,
    });
    if (!rpcResult.error) return rpcResult;

    const { data, error } = await supabase.functions.invoke('get-availability', {
      body: { company_id, service_id, employee_id, date, ignore_min_advance }
    });

    if (error) {
      console.error("Error calling get-availability edge function:", error);
      return rpcResult;
    }

    return {
      slots: (data?.slots ?? []) as string[],
      reason: (data?.reason ?? null) as string | null,
    };
  } catch (error) {
    console.error("Error calculating availability:", error);
    return {
      slots: [] as string[],
      reason: 'error' as string | null,
      error: error instanceof Error ? error.message : 'Erro ao consultar disponibilidade',
    };
  }
};

export const AVAILABILITY_REASON_LABELS: Record<string, string> = {
  no_schedule_published: 'Ainda não há escala publicada para esta data. Tente outra data ou aguarde a publicação.',
  no_entry: 'O profissional não possui escala definida para este dia.',
  off_F: 'Folga do profissional.',
  off_A: 'Profissional ausente neste dia.',
  off_FE: 'Profissional em férias.',
  off_D: 'Profissional desligado.',
  off_DO: 'Day-off do profissional.',
  terminated: 'Profissional desligado.',
  absence: 'Profissional em ausência/férias/atestado.',
  company_closed: 'Empresa fechada neste dia.',
  past_date: 'Data já passada.',
  beyond_max_advance: 'Data fora da janela permitida para agendamento.',
  employee_not_found: 'Profissional não encontrado.',
  service_not_found: 'Serviço não encontrado.',
  rpc_error: 'Erro ao consultar disponibilidade.',
  edge_error: 'Erro ao consultar disponibilidade.',
  error: 'Erro ao consultar disponibilidade.',
  no_slots: 'Sem horários disponíveis nesta data.',
  booking_unavailable: BOOKING_UNAVAILABLE_MESSAGE,
  autonomous_unavailable: 'O profissional não atende neste dia (sem disponibilidade cadastrada).',
  night_shift: 'Profissional em plantão noturno neste dia, sem atendimento ao público.',
};



// Profissional só aparece para agendar se tiver pelo menos um dia com
// slot real na janela: fixo/dono precisa de escala aprovada com dia de
// trabalho; autônomo precisa de disponibilidade cadastrada. Sem escala
// ou sem disponibilidade, não entra na lista.
export const filterBookableProfessionals = async <T extends { id: string }>(
  candidates: T[],
  company_id: string,
  service_id: string,
  ignore_min_advance = false,
): Promise<T[]> => {
  if (!candidates.length || !service_id) return [];
  if (!(await checkPublicBookingGate(company_id))) return [];
  const { from, to } = bookableWindow();
  const checked = await Promise.all(
    candidates.map(async (candidate) => {
      const { data, error } = await supabase.rpc("list_available_dates", {
        p_company: company_id,
        p_employee: candidate.id,
        p_service: service_id,
        p_from: from,
        p_to: to,
        ...(ignore_min_advance ? { p_ignore_min_advance: true } : {}),
      });
      if (error) {
        // Uma nova tentativa: falha passageira de rede nao pode virar
        // "nenhum profissional disponivel".
        const retry = await supabase.rpc("list_available_dates", {
          p_company: company_id,
          p_employee: candidate.id,
          p_service: service_id,
          p_from: from,
          p_to: to,
          ...(ignore_min_advance ? { p_ignore_min_advance: true } : {}),
        });
        if (retry.error) {
          console.error("Erro ao validar escala do profissional:", retry.error);
          throw retry.error;
        }
        return (retry.data ?? []).length > 0 ? candidate : null;
      }
      return (data ?? []).length > 0 ? candidate : null;
    }),
  );
  return checked.filter((c): c is T => c !== null);
};
