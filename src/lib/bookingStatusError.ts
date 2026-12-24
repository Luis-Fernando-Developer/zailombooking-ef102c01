// Traduz o erro real da atualizacao de status do agendamento para uma
// mensagem especifica em portugues. Erro generico escondendo a causa e
// defeito: quem esta no balcao precisa saber se foi permissao, prazo,
// horario ocupado ou agendamento ja encerrado.
export function bookingStatusErrorMessage(error: any): string {
  const detail = String(error?.details ?? error?.detail ?? "");
  const message = String(error?.message ?? "");
  const code = String(error?.code ?? "");
  const haystack = `${detail} ${message}`.toLowerCase();

  if (haystack.includes("slot_unavailable_on_confirmation") ||
      haystack.includes("esse horário não está mais disponível") ||
      haystack.includes("esse horario nao esta mais disponivel")) {
    return "Esse horário não está mais disponível para esse profissional. Reagende ou realoque o cliente para outro horário/profissional.";
  }
  if (haystack.includes("local_booking_expired") ||
      haystack.includes("prazo para confirmar")) {
    return "O prazo para confirmar este agendamento expirou. Peça para o cliente agendar de novo ou crie um novo agendamento no painel.";
  }
  if (haystack.includes("booking_confirm_permission_denied") ||
      haystack.includes("não tem permissão para confirmar") ||
      haystack.includes("nao tem permissao para confirmar")) {
    return "Você não tem permissão para confirmar este agendamento. Peça para um gestor ou para o profissional do agendamento confirmar.";
  }
  if (haystack.includes("booking_not_local_pending")) {
    return "Este agendamento não está mais pendente de confirmação. Atualize a lista para ver o status atual.";
  }
  if (haystack.includes("booking_locked_final_status") ||
      haystack.includes("cancelado ou concluído é imutável") ||
      haystack.includes("cancelado ou concluido e imutavel")) {
    return "Agendamento cancelado ou concluído não pode mudar de status. Crie um novo agendamento se o cliente ainda for atendido.";
  }
  if (haystack.includes("booking_no_show")) {
    return "Agendamento marcado como não compareceu só pode ser reagendado para uma nova data, horário ou profissional.";
  }
  if (haystack.includes("booking_finalize_status_only")) {
    return "Ao cancelar, concluir ou marcar não compareceu, apenas o status pode ser alterado.";
  }
  if (code === "42703" || code === "42P01" || code === "42883" ||
      haystack.includes("has no field") ||
      haystack.includes("does not exist")) {
    return "O servidor está com uma versão desatualizada desta confirmação. Avise o suporte para reaplicar a atualização do sistema e tente de novo depois.";
  }
  if (code === "42501" ||
      haystack.includes("permission denied") ||
      haystack.includes("row-level security") ||
      haystack.includes("row level security")) {
    return "Você não tem permissão para alterar este agendamento. Peça para um gestor fazer essa alteração.";
  }
  if (haystack.includes("não autenticado") || haystack.includes("nao autenticado") ||
      haystack.includes("jwt") || haystack.includes("session")) {
    return "Sua sessão expirou. Entre de novo e tente confirmar outra vez.";
  }

  // Mensagem do servidor ja em portugues e sem jargao interno: mostra ela.
  const looksInternal =
    /relation|column|function|schema|sqlstate|constraint|violates|syntax|does not exist|undefined|null value/i.test(message);
  if (message && !looksInternal && /[áàâãéêíóôõúç]/i.test(message)) {
    return message;
  }
  return "Não foi possível atualizar o status do agendamento agora. Tente de novo; se continuar, avise o suporte com o horário do agendamento.";
}
