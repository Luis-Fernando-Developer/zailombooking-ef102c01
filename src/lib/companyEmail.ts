import { supabase } from "@/lib/supabaseClient";

export async function loadCompanyBySlug(slug?: string) {
  if (!slug) return null;
  const { data } = await supabase.from("companies").select("id,name").eq("slug", slug).maybeSingle();
  return data as { id: string; name: string } | null;
}

export async function invokeCompanyEmail(body: Record<string, unknown>) {
  const { data, error } = await supabase.functions.invoke("company-email", { body });
  if (error) {
    let msg = "Nao foi possivel concluir agora.";
    try { const j = await (error as any).context?.json?.(); if (j?.error) msg = j.error; } catch { /* mantem */ }
    throw new Error(msg);
  }
  if ((data as any)?.error) throw new Error((data as any).error);
  return data;
}
