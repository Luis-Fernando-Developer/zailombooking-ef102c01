import { queueForCompany, queueForEmployee } from "../src/lib/servicePoints";
const rows = [
  { id:"a", employee_id:"dono", booking_date:"2026-12-24", booking_time:"19:00", booking_status:"pending", checked_in_at:null },
  { id:"b", employee_id:"colab", booking_date:"2026-12-24", booking_time:"18:40", booking_status:"confirmed", checked_in_at:"2026-12-24T18:29:00-03:00" },
  { id:"c", employee_id:"colab", booking_date:"2026-12-24", booking_time:"18:00", booking_status:"confirmed", checked_in_at:"2026-12-24T17:50:00-03:00", checked_out_at:"2026-12-24T18:20:00-03:00" },
  { id:"d", employee_id:"dono", booking_date:"2026-12-24", booking_time:"18:50", booking_status:"confirmed", checked_in_at:"2026-12-24T18:40:00-03:00" },
];
const own = queueForEmployee(rows,{employeeId:"dono",workDate:"2026-12-24",calledBookingIds:[]}).map(r=>r.id);
const all = queueForCompany(rows,{workDate:"2026-12-24",calledBookingIds:[]}).map(r=>r.id);
const called = queueForCompany(rows,{workDate:"2026-12-24",calledBookingIds:["b"]}).map(r=>r.id);
if (JSON.stringify(own)!=='["d"]') throw new Error("own "+own);
if (JSON.stringify(all)!=='["b","d"]') throw new Error("all "+all);
if (JSON.stringify(called)!=='["d"]') throw new Error("called "+called);
console.log("call queue 3/3");
