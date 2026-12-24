// Janela de agendamento em data local (sem deslocar o dia pelo UTC):
// hoje entra sempre; quem decide se hoje é selecionável é o slot
// futuro que cabe o serviço, via list_available_dates/get_available_slots.
export const bookableWindow = (now = new Date(), days = 31) => {
  const fmt = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const to = new Date(from);
  to.setDate(from.getDate() + Math.max(1, days) - 1);
  return { from: fmt(from), to: fmt(to) };
};
