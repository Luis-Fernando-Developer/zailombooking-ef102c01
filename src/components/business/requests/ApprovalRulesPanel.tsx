import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/lib/supabaseClient";
import { fetchApprovalRules, upsertApprovalRule, REQUEST_TYPE_LABELS, ApprovalRule, DEFAULT_APPROVER_PERMISSIONS } from "@/lib/api/requests";

export function ApprovalRulesPanel({ tenantId }: { tenantId: string }) {
  const { toast } = useToast();
  const [rules, setRules] = useState<Record<string, ApprovalRule | null>>({});
  const [catalog, setCatalog] = useState<{ code: string; name: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingType, setSavingType] = useState<string | null>(null);
  const types = Object.keys(REQUEST_TYPE_LABELS);
  useEffect(() => {
    Promise.all([
      fetchApprovalRules(tenantId),
      supabase.from("permissions").select("code,name").eq("is_active", true).order("module").order("sort_order"),
    ]).then(([list, perms]) => {
      const map: Record<string, ApprovalRule | null> = {};
      types.forEach((t) => { map[t] = list.find((r) => r.request_type === t) ?? null; });
      setRules(map); setCatalog((perms.data ?? []) as any);
    }).finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenantId]);
  const selected = (type: string) => rules[type]?.approver_permissions?.length ? rules[type]!.approver_permissions : (DEFAULT_APPROVER_PERMISSIONS[type] ?? []);
  const toggle = (type: string, code: string) => {
    const cur = selected(type);
    const next = cur.includes(code) ? cur.filter((c) => c !== code) : [...cur, code];
    setRules({ ...rules, [type]: { ...(rules[type] ?? { id: "", tenant_id: tenantId, request_type: type, approver_roles: [], auto_apply: false }), approver_permissions: next } as ApprovalRule });
  };
  const save = async (type: string) => {
    setSavingType(type);
    try {
      await upsertApprovalRule({ tenant_id: tenantId, request_type: type, approver_permissions: selected(type), approver_roles: [], auto_apply: rules[type]?.auto_apply ?? false });
      toast({ title: "Regra salva" });
    } catch (e: any) { toast({ title: "Erro", description: e.message, variant: "destructive" }); }
    finally { setSavingType(null); }
  };
  if (loading) return <p className="text-sm text-muted-foreground">Carregando regras…</p>;
  return (
    <div className="grid gap-4 md:grid-cols-2">
      {types.map((type) => (
        <Card key={type}>
          <CardHeader><CardTitle className="text-base">{REQUEST_TYPE_LABELS[type]}</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <p className="text-xs text-muted-foreground">Quem tiver qualquer uma destas permissões pode aprovar (proprietário sempre pode):</p>
            <div className="max-h-56 space-y-2 overflow-y-auto pr-1">
              {catalog.map((perm) => (
                <label key={perm.code} className="flex min-w-0 items-start gap-2 text-sm">
                  <Checkbox className="mt-0.5 shrink-0" checked={selected(type).includes(perm.code)} onCheckedChange={() => toggle(type, perm.code)} />
                  <span className="min-w-0 break-words">{perm.name}</span>
                </label>
              ))}
            </div>
            <Button size="sm" onClick={() => save(type)} disabled={savingType === type}>{savingType === type ? "Salvando…" : "Salvar"}</Button>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
