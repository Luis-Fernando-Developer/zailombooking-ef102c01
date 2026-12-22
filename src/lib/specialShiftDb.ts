// Leitura dos horários especiais (migration 2309). Sem a tabela,
// devolve ready=false e a geração segue o padrão do setor.
import { supabase } from "@/lib/supabaseClient";
import type { SpecialShift } from "@/lib/specialShift";

export async function loadSpecialShifts(
  companyId: string,
): Promise<{ ready: boolean; shifts: SpecialShift[] }> {
  const { data, error } = await supabase
    .from("employee_special_shifts").select("*").eq("company_id", companyId);
  if (error) return { ready: false, shifts: [] };
  return {
    ready: true,
    shifts: ((data ?? []) as any[]).map((row) => ({
      employeeId: row.employee_id,
      sectorId: row.sector_id,
      start: String(row.shift_start).slice(0, 5),
      end: String(row.shift_end).slice(0, 5),
    })),
  };
}
