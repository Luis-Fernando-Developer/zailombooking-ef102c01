import { attendanceTicketHtml } from "../src/lib/attendanceTicket";
const html = attendanceTicketHtml({companyName:"Clínica <X>",clientName:"Ana & Bia",code:"517888",serviceName:"Barba",employeeName:"João",dateLabel:"24/12/2026",timeLabel:"18:40"});
if(!html.includes("517888")||!html.includes("80mm")||html.includes("<X>")||!html.includes("Ana &amp; Bia")) throw new Error("ticket");
console.log("ticket ok");
