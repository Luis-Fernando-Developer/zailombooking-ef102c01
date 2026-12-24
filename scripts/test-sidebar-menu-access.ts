import { annotateMenuAccess } from "../src/lib/sidebarMenuAccess";
const items = [
  { title: "Agendamentos", permission: "bookings.view" },
  { title: "Financeiro", permission: "finance.view" },
  { title: "Minha Carteira", permission: "wallet.own" },
  { title: "Automações", permission: "chatbot.view", children: [
    { title: "Flow", permission: "chatbot.view" },
    { title: "Disparos", permission: "whatsapp.manage" },
  ]},
  { title: "Integrações", permission: "whatsapp.view", children: [
    { title: "WhatsApp", permission: "whatsapp.view" },
  ]},
];
// João: só visualiza agendamentos e disparos (parcial).
const joao = annotateMenuAccess(items, (p) => ["bookings.view", "whatsapp.manage"].includes(p ?? ""));
const by = Object.fromEntries(joao.map((i) => [i.title, i]));
console.assert(by["Agendamentos"].access === "allowed", "parcial liberado");
console.assert(by["Financeiro"].access === "locked", "sem permissão = cadeado visível");
console.assert(!by["Minha Carteira"], "menu pessoal de outro papel some, sem cadeado");
console.assert(by["Automações"].access === "allowed", "grupo com filho liberado abre");
console.assert(by["Automações"].children?.[0].access === "locked", "filho sem permissão travado");
console.assert(by["Automações"].children?.[1].access === "allowed", "filho com permissão liberado");
console.assert(by["Integrações"].access === "locked", "grupo sem nenhum filho = cadeado");
const dono = annotateMenuAccess(items, () => true);
console.assert(dono.every((i) => i.access === "allowed"), "dono tudo liberado");
console.log("test-sidebar-menu-access: ok");
