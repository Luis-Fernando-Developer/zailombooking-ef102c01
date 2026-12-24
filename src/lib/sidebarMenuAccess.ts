// Cadeado da sidebar: menu sem permissão continua visível, mas
// travado. Quem decide é o servidor (permissões vindas da RPC
// get_my_company_permissions + RLS nas tabelas); a sidebar só
// mostra o resultado. Mexer no DOM/F12 destrava o desenho, não
// os dados: sem permissão o banco recusa leitura e escrita.
// Menu pessoal (carteira própria, investimento, holerites) não
// é permissão: quem não é autônomo/sócio/colaborador nem vê,
// em vez de ver cadeado de algo que não é dele.
export type MenuAccess = "allowed" | "locked" | "hidden";
export interface AccessMenuItem {
  title: string;
  permission?: string;
  children?: AccessMenuItem[];
}
export type AnnotatedMenuItem<T extends AccessMenuItem> = T & {
  access: Exclude<MenuAccess, "hidden">;
  children?: AnnotatedMenuItem<T>[];
};
const PERSONAL = new Set(["wallet.own", "partner.own", "payslips.own"]);
export function annotateMenuAccess<T extends AccessMenuItem>(
  items: T[],
  canAccess: (permission?: string) => boolean,
): AnnotatedMenuItem<T>[] {
  const out: AnnotatedMenuItem<T>[] = [];
  for (const item of items) {
    if (item.permission && PERSONAL.has(item.permission) && !canAccess(item.permission)) continue;
    if (!item.children?.length) {
      out.push({ ...item, access: canAccess(item.permission) ? "allowed" : "locked" });
      continue;
    }
    const children = annotateMenuAccess(item.children as T[], canAccess);
    const anyAllowed = children.some((c) => c.access === "allowed");
    out.push({ ...item, children, access: anyAllowed ? "allowed" : "locked" });
  }
  return out;
}
