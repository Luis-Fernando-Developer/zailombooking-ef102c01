// Teste puro do caminho super admin -> posse temporária.
// Lê os arquivos como texto (não executa a Edge Function) e confere a ordem:
// credencial -> claim awaiting_company_confirmation -> trial/cobrança/e-mail.
import { readFileSync } from "node:fs";

const fn = readFileSync("supabase/functions/create-admin-user/index.ts", "utf8");
const front = readFileSync("src/pages/admin/CreateCompany.tsx", "utf8");

let passed = 0;
function check(name: string, ok: boolean) {
  if (!ok) throw new Error(`FALHOU: ${name}`);
  passed++;
  console.log(`ok - ${name}`);
}

const credentialAt = fn.indexOf("create_owner_company_credential");
const claimAt = fn.indexOf('from("company_ownership_claims").insert');
const trialAt = fn.indexOf("admin_start_company_trial");
check("claim inserido apos a credencial", credentialAt >= 0 && claimAt > credentialAt);
check("claim antes de trial/cobranca/email", trialAt > claimAt);
check("status inicial igual ao da landing page", fn.includes('status: "awaiting_company_confirmation"'));
check("possession_email normalizado", fn.includes("possession_email: String(email).trim().toLowerCase()"));
check("claim vincula usuario e funcionario da posse", fn.includes("possession_user_id: createData.user.id") && fn.includes("possession_employee_id: ownerAccess.employee_id"));
check("erro no claim aborta (nao so loga)", fn.includes("if (claimError)") && fn.includes("Não foi possível registrar a posse inicial da empresa."));
check("front pede e-mail de quem tera a posse inicial", front.includes("E-mail de quem terá a posse inicial da empresa"));
check("front explica as 24 horas", front.includes("tem 24 horas para vincular o proprietário real"));

console.log(`${passed}/8 testes passaram`);
