// Duração de combo é derivada: sempre a soma das durações ATUAIS dos
// serviços que o compõem. total_duration_minutes gravado é só cache
// (mantido pela migration 2313); se um serviço muda de duração, a soma
// atual vence o valor gravado. Não existe duração manual de combo.

type ComboItemLike = {
  service_id?: string | null;
  service?: { duration_minutes?: number | null } | null;
  services?:
    | { duration_minutes?: number | null }
    | { duration_minutes?: number | null }[]
    | null;
  [key: string]: unknown;
};

function itemDuration(item: ComboItemLike): number {
  const fromService = Number(item?.service?.duration_minutes) || 0;
  if (fromService > 0) return fromService;
  const joined = Array.isArray(item?.services) ? item.services[0] : item?.services;
  return Number(joined?.duration_minutes) || 0;
}

/** Soma das durações atuais dos itens (0 quando não dá para calcular). */
export function comboItemsDuration(items: ComboItemLike[] | null | undefined): number {
  return (items ?? []).reduce((sum, item) => sum + itemDuration(item), 0);
}

/**
 * Duração vigente do combo: soma atual dos serviços; o valor gravado só
 * entra como reserva quando os itens não trazem duração (ex.: serviço
 * excluído), para nunca mostrar zero à toa.
 */
export function comboDurationMinutes(combo: {
  total_duration_minutes?: number | null;
  items?: ComboItemLike[] | null;
  service_combo_items?: ComboItemLike[] | null;
} | null | undefined): number {
  const fromItems = comboItemsDuration(combo?.items ?? combo?.service_combo_items);
  if (fromItems > 0) return fromItems;
  return Number(combo?.total_duration_minutes) || 0;
}
