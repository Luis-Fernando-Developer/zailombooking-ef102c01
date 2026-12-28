
export const fontOptions = [
  { value: "Inter", label: "Inter" },
  { value: "Roboto", label: "Roboto" },
  { value: "Open Sans", label: "Open Sans" },
  { value: "Poppins", label: "Poppins" },
  { value: "Playfair Display", label: "Playfair Display" },
  { value: "Montserrat", label: "Montserrat" },
  { value: "Berkshire Swash", label: "Berkshire Swash" },
  { value: "My Soul", label: "My Soul" },
  { value: "Bebas Neue", label: "Bebas Neue" },
  { value: "Rubik Puddles", label: "Rubik Puddles" },
  { value: "Henny Penny", label: "Henny Penny" },
  { value: "Londrina Shadow", label: "Londrina Shadow" },
  { value: "Lavishly Yours", label: "Lavishly Yours" },
  { value: "Fleur De Leah", label: "Fleur De Leah" },
  { value: "Tangerine", label: "Tangerine" },
  { value: "Ballet", label: "Ballet" },
  { value: "Mea Culpa", label: "Mea Culpa" },
  { value: "Imperial Script", label: "Imperial Script" },
  { value: "Manufacturing Consent", label: "Manufacturing Consent" },
];

export const fontWeightOptions = [
  { value: "300", label: "300 — Light" },
  { value: "400", label: "400 — Regular" },
  { value: "500", label: "500 — Medium" },
  { value: "600", label: "600 — Semi Bold" },
  { value: "700", label: "700 — Bold" },
  { value: "800", label: "800 — Extra Bold" },
  { value: "900", label: "900 — Black" },
];

export interface TypographyConfig {
  text?: string;
  family: string;
  size: number;
  weight: string;
  colorType: "solid" | "gradient";
  color: string;
  gradient?: {
    type: "linear" | "radial";
    angle: number;
    colors: string[];
  };
  alignment: "left" | "center" | "right";
  lineHeight?: number;
  letterSpacing?: number;
}

export const defaultTypography: TypographyConfig = {
  family: "Inter",
  size: 16,
  weight: "400",
  colorType: "solid",
  color: "#000000",
  alignment: "left",
  lineHeight: 1.2,
  letterSpacing: 0
};

export interface ButtonConfig {
  background_type?: "solid" | "gradient";
  background_color?: string;
  background_gradient?: any;
  typography?: TypographyConfig;
  border_radius?: number;
  padding_v?: number;
  padding_h?: number;
  hover_background_color?: string;
  hover_text_color?: string;
}

export interface CardConfig {
  background_type?: "solid" | "gradient";
  background_color?: string;
  background_gradient?: any;
  title_typography?: TypographyConfig;
  description_typography?: TypographyConfig;
  price_typography?: TypographyConfig;
  border_radius?: number;
  has_border?: boolean;
  border_width?: number;
  border_sides?: string[];
  border_color?: string;
  has_shadow?: boolean;
  shadow_offset_x?: number;
  shadow_offset_y?: number;
  shadow_blur?: number;
  shadow_spread?: number;
  shadow_color?: string;
}

export interface SectionConfig {
  show?: boolean;
  background_type?: "solid" | "gradient";
  background_color?: string;
  background_gradient?: any;
  title_typography?: TypographyConfig;
  buttons?: ButtonConfig;
  cards?: CardConfig;
  badge_combos?: ButtonConfig;
  show_map?: boolean;
  show_business_hours?: boolean;
  show_description?: boolean;
  description_typography?: TypographyConfig;
}

export interface StepConfig {
  // Container (card do step; fundo da página vem do corpo da landing)
  container_background_type?: "solid" | "gradient";
  container_background_color?: string;
  container_background_gradient?: any;
  container_border_radius?: number;
  container_border_color?: string;
  container_border_width?: number;
  // Título e descrição do step
  title_typography?: TypographyConfig;
  description_typography?: TypographyConfig;
  // Rótulo de seção dentro do step ("Datas disponíveis", "Horários disponíveis")
  section_label_typography?: TypographyConfig;
  // Card do item (serviço, profissional) — fundo, textos, borda, raio
  item_card?: CardConfig;
  // Item selecionado
  item_selected_background_color?: string;
  item_selected_border_color?: string;
  item_selected_text_color?: string;
  // Avatar do profissional (sem foto)
  avatar_background_color?: string;
  avatar_icon_color?: string;
  // Check
  check_color?: string;
  // Botões (continuar, voltar, etc)
  continue_button?: ButtonConfig;
  back_button?: ButtonConfig;
  secondary_button?: ButtonConfig;
  login_button?: ButtonConfig;
  // Step Calendário — moldura e datas
  calendar_frame_background_color?: string;
  calendar_frame_border_color?: string;
  calendar_frame_border_width?: number;
  calendar_frame_border_radius?: number;
  available_date_color?: string;
  available_date_text_color?: string;
  current_date_color?: string;
  current_date_text_color?: string;
  selected_date_color?: string;
  selected_date_text_color?: string;
  unavailable_date_color?: string;
  unavailable_date_text_color?: string;
  calendar_header_color?: string;
  weekday_color?: string;
  calendar_nav_button_color?: string;
  // Step Horários
  slot_background_color?: string;
  slot_text_color?: string;
  slot_border_color?: string;
  slot_border_width?: number;
  slot_selected_color?: string;
  slot_selected_text_color?: string;
  slot_border_radius?: number;
  slot_typography?: TypographyConfig;
  // Resumo (confirmação de dados e sucesso)
  summary_background_color?: string;
  summary_border_color?: string;
  summary_border_width?: number;
  summary_border_radius?: number;
  summary_label_typography?: TypographyConfig;
  summary_value_typography?: TypographyConfig;
  discount_color?: string;
  // Inputs (cupom, observações, CPF, cartão)
  input_background_color?: string;
  input_text_color?: string;
  input_placeholder_color?: string;
  input_border_color?: string;
  input_border_radius?: number;
  input_label_typography?: TypographyConfig;
  hint_color?: string;
  coupon_button?: ButtonConfig;
  // Modal de pagamento
  modal_background_type?: "solid" | "gradient";
  modal_background_color?: string;
  modal_background_gradient?: any;
  modal_border_color?: string;
  modal_border_radius?: number;
  modal_title_typography?: TypographyConfig;
  modal_text_color?: string;
  modal_muted_color?: string;
  countdown_color?: string;
  method_background_color?: string;
  method_text_color?: string;
  method_border_color?: string;
  method_border_radius?: number;
  method_selected_background_color?: string;
  method_selected_border_color?: string;
  method_selected_text_color?: string;
  primary_button?: ButtonConfig;
  pay_later_button?: ButtonConfig;
  copy_button?: ButtonConfig;
  qr_frame_background_color?: string;
  qr_frame_border_color?: string;
  qr_frame_border_radius?: number;
  payload_background_color?: string;
  payload_text_color?: string;
  waiting_color?: string;
  spinner_color?: string;
  // Sucesso (step de confirmação final)
  success_icon_color?: string;
  success_icon_background_color?: string;
  success_animation?: "none" | "pop" | "pulse" | "draw";
  loading_animation?: "spin" | "pulse" | "none";
  password_card_background_color?: string;
  password_card_border_color?: string;
  password_card_border_radius?: number;
  password_label_color?: string;
  password_text_color?: string;
  password_hint_color?: string;
  badge_background_color?: string;
  badge_text_color?: string;
  pay_now_button?: ButtonConfig;
  home_button?: ButtonConfig;
}

export interface StepsConfig {
  services: StepConfig;
  professional: StepConfig;
  calendar: StepConfig;
  slots: StepConfig;
  login: StepConfig;
  payment: StepConfig;
  confirmation: StepConfig;
}

export const defaultStepConfig: StepConfig = {
  container_background_type: "solid",
  container_background_color: "#ffffff",
  container_border_radius: 12,
  check_color: "#3b82f6",
  continue_button: {
    background_type: "solid",
    background_color: "#3b82f6",
    typography: { family: "Inter", size: 14, weight: "600", colorType: "solid", color: "#ffffff", alignment: "center" },
    border_radius: 8,
    padding_v: 10,
    padding_h: 24,
  },
  back_button: {
    background_type: "solid",
    background_color: "#e2e8f0",
    typography: { family: "Inter", size: 14, weight: "600", colorType: "solid", color: "#475569", alignment: "center" },
    border_radius: 8,
    padding_v: 10,
    padding_h: 24,
  },
  secondary_button: {
    background_type: "solid",
    background_color: "#f1f5f9",
    typography: { family: "Inter", size: 14, weight: "600", colorType: "solid", color: "#3b82f6", alignment: "center" },
    border_radius: 8,
    padding_v: 10,
    padding_h: 24,
  },
  login_button: {
    background_type: "solid",
    background_color: "#3b82f6",
    typography: { family: "Inter", size: 14, weight: "600", colorType: "solid", color: "#ffffff", alignment: "center" },
    border_radius: 8,
    padding_v: 10,
    padding_h: 24,
  },
  available_date_color: "#3b82f6",
  current_date_color: "#8b5cf6",
  selected_date_color: "#22c55e",
  selected_date_text_color: "#ffffff",
  unavailable_date_color: "#cbd5e1",
  calendar_header_color: "#1e293b",
  weekday_color: "#64748b",
  calendar_nav_button_color: "#3b82f6",
  slot_selected_color: "#3b82f6",
  slot_selected_text_color: "#ffffff",
  slot_border_radius: 8,
  success_icon_color: "#22c55e",
  success_icon_background_color: "#dcfce7",
  success_animation: "pop",
  loading_animation: "spin",
  spinner_color: "#3b82f6",
  badge_background_color: "#22c55e",
  badge_text_color: "#ffffff",
};

export const defaultPaymentStepConfig: StepConfig = {
  ...defaultStepConfig,
  modal_background_type: "solid",
  modal_background_color: "#ffffff",
  modal_border_radius: 12,
  countdown_color: "#d97706",
  method_border_radius: 8,
  primary_button: {
    background_type: "solid",
    background_color: "#22c55e",
    typography: { family: "Inter", size: 14, weight: "600", colorType: "solid", color: "#ffffff", alignment: "center" },
    border_radius: 8,
    padding_v: 10,
    padding_h: 24,
  },
  pay_later_button: {
    background_type: "solid",
    background_color: "#f1f5f9",
    typography: { family: "Inter", size: 14, weight: "600", colorType: "solid", color: "#0f172a", alignment: "center" },
    border_radius: 8,
    padding_v: 10,
    padding_h: 24,
  },
  copy_button: {
    background_type: "solid",
    background_color: "#f1f5f9",
    typography: { family: "Inter", size: 13, weight: "600", colorType: "solid", color: "#0f172a", alignment: "center" },
    border_radius: 8,
    padding_v: 8,
    padding_h: 16,
  },
};

export const defaultStepsConfig: StepsConfig = {
  services: { ...defaultStepConfig },
  professional: { ...defaultStepConfig },
  calendar: { ...defaultStepConfig },
  slots: { ...defaultStepConfig },
  login: { ...defaultStepConfig, secondary_button: { background_type: "solid", background_color: "#f1f5f9", typography: { family: "Inter", size: 14, weight: "600", colorType: "solid", color: "#3b82f6", alignment: "center" }, border_radius: 8, padding_v: 10, padding_h: 24 } },
  payment: { ...defaultPaymentStepConfig },
  confirmation: { ...defaultStepConfig },
};

export interface CustomizationData {
  // Área do cliente (painel do cliente final), separada da landing page.
  client_area?: import("@/lib/clientAreaTheme").ClientAreaTheme;
  body: {
    font_family: string;
    background_color: string;
  };
  steps?: StepsConfig;
  header: {
    position: "fixed" | "relative";
    background_type: "solid" | "gradient";
    background_color: string;
    background_gradient: any;
    menu_typography: TypographyConfig;
    buttons: ButtonConfig;
  };
  hero: {
    show?: boolean;
    background_type: "solid" | "gradient";
    background_color: string;
    background_gradient: any;
    title_typography: TypographyConfig;
    description_typography: TypographyConfig;
    buttons: ButtonConfig;
  };
  services: SectionConfig;
  professionals: SectionConfig;
  about: SectionConfig;
  footer: {
    background_type: "solid" | "gradient";
    background_color: string;
    background_gradient: any;
    typography: TypographyConfig;
  };
  extra: {
    integrations?: import("@/lib/marketingIntegrations").MarketingIntegrations;
    lead_form?: { enabled?: boolean; title?: string; description?: string; button_text?: string; show_email?: boolean; show_message?: boolean };
    instagram_feed?: import("@/lib/instagramFeed").InstagramFeedConfig;
  };
}
