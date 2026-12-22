import { useState, useEffect } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { supabase } from "@/lib/supabaseClient";
import { useToast } from "@/hooks/use-toast";
import { Save, ChevronDown, ChevronUp, Send } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { createRequest } from "@/lib/api/requests";

interface EmployeeScheduleConfigProps {
  companyId: string;
  /** Esconde o próprio supervisor da lista (não pode editar a própria escala) */
  excludeEmployeeId?: string;
  /** Roles a remover da lista de selecionáveis (ex.: ['owner','manager']) */
  excludeRoles?: string[];
  /** Se true, "Salvar" abre solicitação (schedule_change) ao invés de gravar direto */
  useRequestFlow?: boolean;
}

interface Employee {
  id: string;
  name: string;
}

// Aligned with database schema - employee_schedules table
interface EmployeeSchedule {
  id?: string;
  employee_id: string;
  day_of_week: number;
  is_working: boolean;
  start_time: string | null;
  end_time: string | null;
  break_start: string | null;
  break_end: string | null;
}

const DAYS_OF_WEEK = [
  { value: 0, label: "Domingo", short: "Dom" },
  { value: 1, label: "Segunda", short: "Seg" },
  { value: 2, label: "Terça", short: "Ter" },
  { value: 3, label: "Quarta", short: "Qua" },
  { value: 4, label: "Quinta", short: "Qui" },
  { value: 5, label: "Sexta", short: "Sex" },
  { value: 6, label: "Sábado", short: "Sáb" },
];

export function EmployeeScheduleConfig({ companyId, excludeEmployeeId, excludeRoles, useRequestFlow }: EmployeeScheduleConfigProps) {
  const { toast } = useToast();
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [selectedEmployee, setSelectedEmployee] = useState<string>("");
  const [schedules, setSchedules] = useState<EmployeeSchedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [openDays, setOpenDays] = useState<number[]>([]);

  useEffect(() => {
    fetchEmployees();
  }, [companyId, excludeEmployeeId, JSON.stringify(excludeRoles)]);

  useEffect(() => {
    if (selectedEmployee) {
      fetchSchedules();
    }
  }, [selectedEmployee]);

  const fetchEmployees = async () => {
    try {
      let query = supabase
        .from('employees')
        .select('id, name, role')
        .eq('company_id', companyId)
        .eq('is_active', true)
        .eq('employee_type', 'fixo')
        .order('name');

      if (excludeRoles && excludeRoles.length > 0) {
        // PostgREST: not.in.(a,b)
        query = query.not('role', 'in', `(${excludeRoles.join(',')})`);
      }
      if (excludeEmployeeId) {
        query = query.neq('id', excludeEmployeeId);
      }

      const { data, error } = await query;

      if (error) throw error;
      const list = (data || []).map(({ id, name }) => ({ id, name }));
      setEmployees(list);

      if (list.length > 0) {
        setSelectedEmployee(list[0].id);
      }
    } catch (error) {
      console.error('Error fetching employees:', error);
    } finally {
      setLoading(false);
    }
  };

  const fetchSchedules = async () => {
    try {
      const { data, error } = await supabase
        .from('employee_schedules')
        .select('id, employee_id, day_of_week, is_working, start_time, end_time, break_start, break_end')
        .eq('employee_id', selectedEmployee)
        .order('day_of_week');

      if (error) throw error;

      // Create default schedules for all days
      const defaultSchedules: EmployeeSchedule[] = DAYS_OF_WEEK.map(day => ({
        employee_id: selectedEmployee,
        day_of_week: day.value,
        is_working: day.value !== 0 && day.value !== 6, // Work Mon-Fri by default
        start_time: "08:00",
        end_time: "18:00",
        break_start: "12:00",
        break_end: "13:00",
      }));

      if (data && data.length > 0) {
        const schedulesMap = new Map(data.map(s => [s.day_of_week, s]));
        const mergedSchedules = defaultSchedules.map(ds => {
          const existing = schedulesMap.get(ds.day_of_week);
          return existing ? {
            id: existing.id,
            employee_id: existing.employee_id || selectedEmployee,
            day_of_week: existing.day_of_week,
            is_working: existing.is_working ?? true,
            start_time: existing.start_time || "08:00",
            end_time: existing.end_time || "18:00",
            break_start: existing.break_start,
            break_end: existing.break_end,
          } : ds;
        });
        setSchedules(mergedSchedules);
      } else {
        setSchedules(defaultSchedules);
      }
    } catch (error) {
      console.error('Error fetching schedules:', error);
    }
  };

  const handleScheduleChange = (dayIndex: number, field: keyof EmployeeSchedule, value: any) => {
    setSchedules(prev => prev.map((s, i) => 
      i === dayIndex ? { ...s, [field]: value } : s
    ));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      if (useRequestFlow) {
        const empName = employees.find(e => e.id === selectedEmployee)?.name ?? 'colaborador';
        await createRequest({
          tenant_id: companyId,
          request_type: 'schedule_change',
          title: `Alteração de escala — ${empName}`,
          description: `Solicitação de alteração da jornada semanal de ${empName}.`,
          priority: 'normal',
          request_payload: {
            employees: [selectedEmployee],
            new_schedule: schedules.map(s => ({
              day_of_week: s.day_of_week,
              is_working: s.is_working,
              start_time: s.start_time,
              end_time: s.end_time,
              break_start: s.break_start || null,
              break_end: s.break_end || null,
            })),
          },
        });
        toast({
          title: "Solicitação enviada",
          description: "A alteração será aplicada após aprovação.",
        });
      } else {
        const { error: delError } = await supabase
          .from('employee_schedules')
          .delete()
          .eq('employee_id', selectedEmployee);
        if (delError) throw delError;

        const { error } = await supabase
          .from('employee_schedules')
          .insert(
            schedules.map(s => ({
              company_id: companyId,
              employee_id: selectedEmployee,
              day_of_week: s.day_of_week,
              is_working: s.is_working,
              start_time: s.start_time,
              end_time: s.end_time,
              break_start: s.break_start || null,
              break_end: s.break_end || null,
            }))
          );

        if (error) throw error;

        toast({
          title: "Sucesso",
          description: "Jornada salva com sucesso!"
        });
      }
    } catch (error: any) {
      console.error('Error saving schedules:', error);
      toast({
        title: "Erro",
        description: error?.message || "Não foi possível salvar a jornada.",
        variant: "destructive"
      });
    } finally {
      setSaving(false);
    }
  };

  const toggleDay = (dayIndex: number) => {
    setOpenDays(prev => 
      prev.includes(dayIndex) 
        ? prev.filter(d => d !== dayIndex) 
        : [...prev, dayIndex]
    );
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center p-8">
        <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-primary"></div>
      </div>
    );
  }

  if (employees.length === 0) {
    return (
      <Card className="card-glow">
        <CardContent className="px-4 sm:px-6 py-8 text-center">
          <p className="text-muted-foreground">
            Nenhum colaborador cadastrado. Adicione colaboradores para configurar jornadas.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="card-glow">
      <CardHeader className="px-4 sm:px-6">
        <CardTitle>Jornada dos Colaboradores</CardTitle>
        <CardDescription>
          Configure a jornada de trabalho semanal para cada colaborador, incluindo horário de intervalo.
        </CardDescription>
      </CardHeader>
      <CardContent className="px-4 sm:px-6 space-y-6">
        <div className="w-full max-w-sm">
          <Label>Selecione o Colaborador</Label>
          <Select value={selectedEmployee} onValueChange={setSelectedEmployee}>
            <SelectTrigger>
              <SelectValue placeholder="Selecione..." />
            </SelectTrigger>
            <SelectContent>
              {employees.map(emp => (
                <SelectItem key={emp.id} value={emp.id}>
                  {emp.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-3">
          {schedules.map((schedule, index) => (
            <Collapsible 
              key={schedule.day_of_week}
              open={openDays.includes(index)}
              onOpenChange={() => toggleDay(index)}
            >
              <div 
                className={`rounded-lg border transition-colors ${
                  schedule.is_working ? 'border-primary/30 bg-card/50' : 'border-muted bg-muted/20'
                }`}
              >
                <CollapsibleTrigger asChild>
                  <div className="flex items-center justify-between gap-2 p-3 cursor-pointer hover:bg-primary/5 sm:p-4">
                    <div className="flex min-w-0 flex-wrap items-center gap-3 [&>button]:shrink-0">
                      <Switch
                        checked={schedule.is_working}
                        onCheckedChange={(checked) => handleScheduleChange(index, 'is_working', checked)}
                        onClick={(e) => e.stopPropagation()}
                      />
                      <span className={`font-medium ${!schedule.is_working && 'text-muted-foreground'}`}>
                        {DAYS_OF_WEEK[schedule.day_of_week].label}
                      </span>
                      {schedule.is_working && (
                        <span className="whitespace-nowrap text-sm text-muted-foreground">
                          {schedule.start_time} - {schedule.end_time}
                        </span>
                      )}
                    </div>
                    {openDays.includes(index) ? (
                      <ChevronUp className="h-4 w-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
                    )}
                  </div>
                </CollapsibleTrigger>

                <CollapsibleContent>
                  {schedule.is_working && (
                    <div className="space-y-4 border-t border-primary/10 px-3 pb-4 pt-4 sm:px-4">
                      <div className="grid grid-cols-2 gap-3 [&>*]:min-w-0 sm:gap-4">
                        <div>
                          <Label className="text-sm">Entrada</Label>
                          <Input
                            type="time"
                            value={schedule.start_time || ""}
                            onChange={(e) => handleScheduleChange(index, 'start_time', e.target.value)}
                          />
                        </div>
                        <div>
                          <Label className="text-sm">Saída</Label>
                          <Input
                            type="time"
                            value={schedule.end_time || ""}
                            onChange={(e) => handleScheduleChange(index, 'end_time', e.target.value)}
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-3 [&>*]:min-w-0 sm:gap-4">
                        <div>
                          <Label className="text-sm">Início do Intervalo</Label>
                          <Input
                            type="time"
                            value={schedule.break_start || ""}
                            onChange={(e) => handleScheduleChange(index, 'break_start', e.target.value || null)}
                            placeholder="--:--"
                          />
                        </div>
                        <div>
                          <Label className="text-sm">Fim do Intervalo</Label>
                          <Input
                            type="time"
                            value={schedule.break_end || ""}
                            onChange={(e) => handleScheduleChange(index, 'break_end', e.target.value || null)}
                            placeholder="--:--"
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </CollapsibleContent>
              </div>
            </Collapsible>
          ))}
        </div>

        <Button onClick={handleSave} disabled={saving} className="w-full sm:w-auto">
          {useRequestFlow ? <Send className="w-4 h-4 mr-2" /> : <Save className="w-4 h-4 mr-2" />}
          {saving
            ? (useRequestFlow ? "Enviando..." : "Salvando...")
            : (useRequestFlow ? "Solicitar alteração" : "Salvar Jornada")}
        </Button>
      </CardContent>
    </Card>
  );
}
