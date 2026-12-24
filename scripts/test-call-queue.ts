import { queueForCompany, queueForEmployee } from "../src/lib/servicePoints";
const rows = [
  { id:"a", employee_id:"dono", booking_date:"2026-12-24", booking_time:"19:00", booking_status:"pending", checked_in_at:null },
  { id:"b", employee_id:"colab", booking_date:"2026-12-24", booking_time:"18:40", booking_status:"confirmed", checked_in_at:"2026-12-24T18:29:00-03:00" },
  { id:"c", employee_id:"colab", booking_date:"2026-12-24", booking_time:"18:00", booking_status:"confirmed", checked_in_at:"2026-12-24T17:50:00-03:00", checked_out_at:"2026-12-24T18:20:00-03:00" },
  { id:"d", employee_id:"dono", booking_date:"2026-12-24", booking_time:"18:50", booking_status:"confirmed", checked_in_at:"2026-12-24T18:40:00-03:00" },
  { id:"e", employee_id:"colab", booking_date:"2026-12-24", booking_time:"19:20", booking_status:"confirmed", checked_in_at:"2026-12-24T19:05:00-03:00" },
];
// Autorizado (recepcao/dono) ve a fila da empresa; profissional ve a propria.
const own = queueForEmployee(rows,{employeeId:"dono",workDate:"2026-12-24",calledBookingIds:[]}).map(r=>r.id);
const colab = queueForEmployee(rows,{employeeId:"colab",workDate:"2026-12-24",calledBookingIds:[]}).map(r=>r.id);
// Atual chamado (b) sai da fila de aguardando; proximo (e) so entra
// como aguardando e a tela/banco travam a chamada ate a saida de b.
const waiting = queueForEmployee(rows,{employeeId:"colab",workDate:"2026-12-24",calledBookingIds:["b"]}).map(r=>r.id);
const all = queueForCompany(rows,{workDate:"2026-12-24",calledBookingIds:["b"]}).map(r=>r.id);
if (JSON.stringify(own)!=='["d"]') throw new Error("own "+own);
if (JSON.stringify(colab)!=='["b","e"]') throw new Error("colab "+colab);
if (JSON.stringify(waiting)!=='["e"]') throw new Error("waiting "+waiting);
if (JSON.stringify(all)!=='["d","e"]') throw new Error("all "+all);
console.log("call queue 4/4");
