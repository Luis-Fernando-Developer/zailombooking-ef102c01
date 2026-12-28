import { useState } from "react";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ColorPicker } from "../ColorPicker";
import { TypographySettings } from "./TypographySettings";
import { ButtonSettings } from "./ButtonSettings";
import { CardSettings } from "./CardSettings";
import { type StepConfig, type StepsConfig, type TypographyConfig, defaultStepConfig, defaultPaymentStepConfig } from "./types";

interface StepsSettingsProps {
  config: StepsConfig;
  onChange: (config: StepsConfig) => void;
  disabled?: boolean;
  onStepFocus?: (step: keyof StepsConfig) => void;
}

const STEP_LABELS: Record<keyof StepsConfig, string> = {
  services: "Step — Serviços",
  professional: "Step — Profissional",
  calendar: "Step — Data (Calendário)",
  slots: "Step — Horários",
  login: "Step — Confirmação dos Dados / Acesso",
  payment: "Modal — Pagamento",
  confirmation: "Step — Agendamento Confirmado",
};

const typo = (size: number, weight: string, color: string, alignment: TypographyConfig["alignment"] = "left"): TypographyConfig =>
  ({ family: "Inter", size, weight, colorType: "solid", color, alignment });


// Campos definidos fora do componente: identidade estável entre renders.
// Se fossem definidos dentro de StepsSettings, cada onChange (arrastar no
// seletor de cor nativo do iOS dispara vários) criaria um tipo de componente
// novo, remontando o <input type="color"> e fechando o seletor sozinho.
interface FieldProps {
  safe: StepsConfig;
  updateStep: (step: keyof StepsConfig, partial: Partial<StepConfig>) => void;
  disabled?: boolean;
  stepKey: keyof StepsConfig;
  field: keyof StepConfig;
  label: string;
}

function ColorField({ safe, updateStep, disabled, stepKey, field, label, fallback }: FieldProps & { fallback: string }) {
  const value = (safe[stepKey][field] as string) || fallback;
  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      <div className="flex gap-2">
        <Input type="color" value={/^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback} onChange={(e) => updateStep(stepKey, { [field]: e.target.value } as Partial<StepConfig>)} className="w-12 shrink-0" disabled={disabled} />
        <Input value={value} onChange={(e) => updateStep(stepKey, { [field]: e.target.value } as Partial<StepConfig>)} disabled={disabled} />
      </div>
    </div>
  );
}

function NumField({ safe, updateStep, disabled, stepKey, field, label, fallback, min = 0, max = 64 }: FieldProps & { fallback: number; min?: number; max?: number }) {
  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      <Input type="number" min={min} max={max} value={(safe[stepKey][field] as number) ?? fallback}
        onChange={(e) => updateStep(stepKey, { [field]: Math.min(max, Math.max(min, parseInt(e.target.value) || 0)) } as Partial<StepConfig>)} disabled={disabled} />
    </div>
  );
}

function TypoField({ safe, updateStep, disabled, stepKey, field, label, fallback }: FieldProps & { fallback: TypographyConfig }) {
  return (
    <TypographySettings label={label} config={(safe[stepKey][field] as TypographyConfig) || fallback}
      onChange={(val) => updateStep(stepKey, { [field]: val } as Partial<StepConfig>)} disabled={disabled} />
  );
}

function BtnField({ safe, updateStep, disabled, stepKey, field, label, fallback }: FieldProps & { fallback: any }) {
  return (
    <ButtonSettings label={label} config={(safe[stepKey][field] as any) || fallback}
      onChange={(val) => updateStep(stepKey, { [field]: val } as Partial<StepConfig>)} disabled={disabled} />
  );
}

export function StepsSettings({ config, onChange, disabled, onStepFocus }: StepsSettingsProps) {
  // Step sendo editado: bloco marcado na lista e preview mostrando ele.
  const [activeStep, setActiveStep] = useState<keyof StepsConfig>("services");
  const focusStep = (key: keyof StepsConfig) => { setActiveStep(key); onStepFocus?.(key); };
  const safe: StepsConfig = { ...config, payment: config.payment || defaultPaymentStepConfig };
  const updateStep = (step: keyof StepsConfig, partial: Partial<StepConfig>) => {
    onChange({ ...safe, [step]: { ...safe[step], ...partial } });
  };

  const renderStepSettings = (stepKey: keyof StepsConfig) => {
    const step = safe[stepKey];
    const isPayment = stepKey === "payment";
    return (
      <Accordion type="single" collapsible className="w-full" onValueChange={(v) => { if (v) focusStep(stepKey); }}>
        <AccordionItem value="container">
          <AccordionTrigger>{isPayment ? "Fundo do Modal" : "Card do Step (container)"}</AccordionTrigger>
          <AccordionContent className="pt-4 space-y-4">
            <p className="text-xs text-muted-foreground">O fundo da página atrás do step é o fundo configurado no Corpo da landing page.</p>
            <ColorPicker
              type={(isPayment ? step.modal_background_type : step.container_background_type) || "solid"}
              solidColor={(isPayment ? step.modal_background_color : step.container_background_color) || "#ffffff"}
              gradientSettings={(isPayment ? step.modal_background_gradient : step.container_background_gradient) || { type: "linear", angle: 45, colors: ["#ffffff", "#f8fafc"] }}
              onTypeChange={(type) => updateStep(stepKey, isPayment ? { modal_background_type: type } : { container_background_type: type })}
              onSolidColorChange={(color) => updateStep(stepKey, isPayment ? { modal_background_color: color } : { container_background_color: color })}
              onGradientChange={(gradient) => updateStep(stepKey, isPayment ? { modal_background_gradient: gradient } : { container_background_gradient: gradient })}
              label={isPayment ? "Fundo do Modal" : "Fundo do Card do Step"}
            />
            <div className="grid grid-cols-2 gap-4">
              <NumField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field={isPayment ? "modal_border_radius" : "container_border_radius"} label="Arredondamento (px)" fallback={12} />
              {!isPayment && <NumField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="container_border_width" label="Espessura da Borda (px)" fallback={1} max={12} />}
              <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field={isPayment ? "modal_border_color" : "container_border_color"} label="Cor da Borda" fallback="#e2e8f0" />
            </div>
          </AccordionContent>
        </AccordionItem>

        <AccordionItem value="typography">
          <AccordionTrigger>Título e Descrição</AccordionTrigger>
          <AccordionContent className="pt-4 space-y-4">
            {isPayment ? (
              <>
                <TypoField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="modal_title_typography" label="Título do Modal" fallback={typo(20, "700", "#0f172a", "center")} />
                <div className="grid grid-cols-2 gap-4">
                  <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="modal_text_color" label="Cor do Texto" fallback="#0f172a" />
                  <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="modal_muted_color" label="Cor do Texto Secundário" fallback="#64748b" />
                  <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="countdown_color" label="Cor do Tempo de Reserva" fallback="#d97706" />
                  <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="waiting_color" label="Cor do Aguardando Confirmação" fallback="#64748b" />
                  <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="spinner_color" label="Cor do Carregamento" fallback="#3b82f6" />
                </div>
              </>
            ) : (
              <>
                <TypoField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="title_typography" label="Título" fallback={typo(24, "700", "#1e293b")} />
                <TypoField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="description_typography" label="Descrição" fallback={typo(14, "400", "#64748b")} />
                {(stepKey === "calendar" || stepKey === "slots") && (
                  <TypoField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="section_label_typography" label={stepKey === "calendar" ? "Rótulo Datas disponíveis" : "Rótulo Horários disponíveis"} fallback={typo(16, "500", "#1e293b")} />
                )}
              </>
            )}
          </AccordionContent>
        </AccordionItem>

        {(stepKey === "services" || stepKey === "professional") && (
          <AccordionItem value="item">
            <AccordionTrigger>{stepKey === "services" ? "Card de cada Serviço" : "Card de cada Profissional"}</AccordionTrigger>
            <AccordionContent className="pt-4 space-y-4">
              <CardSettings label="Card do Item" config={step.item_card || {}} onChange={(val) => updateStep(stepKey, { item_card: val })} disabled={disabled} />
              <div className="grid grid-cols-2 gap-4">
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="item_selected_background_color" label="Fundo do Item Selecionado" fallback="#eff6ff" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="item_selected_border_color" label="Borda do Item Selecionado" fallback="#22c55e" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="item_selected_text_color" label="Texto do Item Selecionado" fallback="#0f172a" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="check_color" label="Cor do Check de Seleção" fallback="#3b82f6" />
                {stepKey === "professional" && <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="avatar_background_color" label="Fundo do Avatar (sem foto)" fallback="#dcfce7" />}
                {stepKey === "professional" && <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="avatar_icon_color" label="Ícone do Avatar" fallback="#166534" />}
              </div>
            </AccordionContent>
          </AccordionItem>
        )}

        {stepKey === "calendar" && (
          <AccordionItem value="calendar">
            <AccordionTrigger>Calendário — Moldura e Datas</AccordionTrigger>
            <AccordionContent className="pt-4 space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="calendar_frame_background_color" label="Fundo da Moldura" fallback="#f8fafc" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="calendar_frame_border_color" label="Borda da Moldura" fallback="#bbf7d0" />
                <NumField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="calendar_frame_border_width" label="Espessura da Borda (px)" fallback={2} max={12} />
                <NumField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="calendar_frame_border_radius" label="Arredondamento da Moldura (px)" fallback={12} />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="calendar_header_color" label="Mês e Ano" fallback="#1e293b" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="weekday_color" label="Dias da Semana (dom, seg…)" fallback="#64748b" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="calendar_nav_button_color" label="Setas de Navegação" fallback="#3b82f6" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="available_date_color" label="Fundo da Data Disponível" fallback="#3b82f6" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="available_date_text_color" label="Número da Data Disponível" fallback="#1e293b" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="unavailable_date_color" label="Fundo da Data Indisponível" fallback="#cbd5e1" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="unavailable_date_text_color" label="Número da Data Indisponível" fallback="#94a3b8" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="current_date_color" label="Destaque da Data Atual (hoje)" fallback="#8b5cf6" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="current_date_text_color" label="Número da Data Atual" fallback="#8b5cf6" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="selected_date_color" label="Fundo da Data Selecionada" fallback="#22c55e" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="selected_date_text_color" label="Número da Data Selecionada" fallback="#ffffff" />
              </div>
            </AccordionContent>
          </AccordionItem>
        )}

        {stepKey === "slots" && (
          <AccordionItem value="slots">
            <AccordionTrigger>Botões de Horário</AccordionTrigger>
            <AccordionContent className="pt-4 space-y-4">
              <TypoField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="slot_typography" label="Texto do Horário" fallback={typo(14, "500", "#0f172a", "center")} />
              <div className="grid grid-cols-2 gap-4">
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="slot_background_color" label="Fundo do Horário" fallback="#ffffff" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="slot_text_color" label="Cor do Horário" fallback="#0f172a" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="slot_border_color" label="Borda do Horário" fallback="#e2e8f0" />
                <NumField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="slot_border_width" label="Espessura da Borda (px)" fallback={1} max={12} />
                <NumField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="slot_border_radius" label="Arredondamento (px)" fallback={8} />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="slot_selected_color" label="Fundo do Horário Selecionado" fallback="#3b82f6" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="slot_selected_text_color" label="Texto do Horário Selecionado" fallback="#ffffff" />
              </div>
            </AccordionContent>
          </AccordionItem>
        )}

        {(stepKey === "login" || stepKey === "confirmation") && (
          <AccordionItem value="summary">
            <AccordionTrigger>Resumo do Agendamento</AccordionTrigger>
            <AccordionContent className="pt-4 space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="summary_background_color" label="Fundo do Resumo" fallback="#f1f5f9" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="summary_border_color" label="Borda do Resumo" fallback="#e2e8f0" />
                <NumField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="summary_border_width" label="Espessura da Borda (px)" fallback={0} max={12} />
                <NumField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="summary_border_radius" label="Arredondamento (px)" fallback={8} />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="discount_color" label="Cor do Desconto do Cupom" fallback="#059669" />
              </div>
              <TypoField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="summary_label_typography" label="Rótulo (Serviço:, Data:, Valor:…)" fallback={typo(14, "400", "#64748b")} />
              <TypoField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="summary_value_typography" label="Valor (nome, data, preço…)" fallback={typo(14, "500", "#0f172a", "right")} />
            </AccordionContent>
          </AccordionItem>
        )}

        {(stepKey === "login" || isPayment) && (
          <AccordionItem value="inputs">
            <AccordionTrigger>{isPayment ? "Campos (CPF e Cartão)" : "Cupom e Observações"}</AccordionTrigger>
            <AccordionContent className="pt-4 space-y-4">
              <TypoField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="input_label_typography" label="Rótulo dos Campos" fallback={typo(14, "500", "#0f172a")} />
              <div className="grid grid-cols-2 gap-4">
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="input_background_color" label="Fundo do Campo" fallback="#ffffff" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="input_text_color" label="Texto Digitado" fallback="#0f172a" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="input_placeholder_color" label="Texto de Exemplo (placeholder)" fallback="#94a3b8" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="input_border_color" label="Borda do Campo" fallback="#e2e8f0" />
                <NumField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="input_border_radius" label="Arredondamento do Campo (px)" fallback={8} />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="hint_color" label="Texto de Ajuda" fallback="#64748b" />
              </div>
              {stepKey === "login" && <BtnField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="coupon_button" label="Botão Aplicar Cupom" fallback={defaultStepConfig.back_button} />}
            </AccordionContent>
          </AccordionItem>
        )}

        {isPayment && (
          <AccordionItem value="methods">
            <AccordionTrigger>Métodos, QR Code e Copiar</AccordionTrigger>
            <AccordionContent className="pt-4 space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="method_background_color" label="Fundo do Método (Pix/Cartão)" fallback="#ffffff" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="method_text_color" label="Texto do Método" fallback="#0f172a" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="method_border_color" label="Borda do Método" fallback="#e2e8f0" />
                <NumField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="method_border_radius" label="Arredondamento do Método (px)" fallback={8} />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="method_selected_background_color" label="Fundo do Método Selecionado" fallback="#f0fdf4" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="method_selected_border_color" label="Borda do Método Selecionado" fallback="#22c55e" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="method_selected_text_color" label="Texto do Método Selecionado" fallback="#0f172a" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="qr_frame_background_color" label="Fundo da Moldura do QR" fallback="#ffffff" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="qr_frame_border_color" label="Borda da Moldura do QR" fallback="#e2e8f0" />
                <NumField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="qr_frame_border_radius" label="Arredondamento da Moldura do QR (px)" fallback={12} />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="payload_background_color" label="Fundo do Código Copia e Cola" fallback="#f8fafc" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="payload_text_color" label="Texto do Copia e Cola" fallback="#64748b" />
              </div>
              <BtnField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="copy_button" label="Botão Copiar Código PIX" fallback={defaultPaymentStepConfig.copy_button} />
            </AccordionContent>
          </AccordionItem>
        )}

        {stepKey === "confirmation" && (
          <AccordionItem value="success">
            <AccordionTrigger>Ícone, Senha e Selo</AccordionTrigger>
            <AccordionContent className="pt-4 space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="success_icon_color" label="Cor do Ícone de Confirmação" fallback="#22c55e" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="success_icon_background_color" label="Fundo do Ícone" fallback="#dcfce7" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="spinner_color" label="Cor do Carregamento" fallback="#3b82f6" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="password_card_background_color" label="Fundo do Card da Senha" fallback="#f0fdf4" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="password_card_border_color" label="Borda do Card da Senha" fallback="#bbf7d0" />
                <NumField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="password_card_border_radius" label="Arredondamento do Card da Senha (px)" fallback={8} />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="password_label_color" label="Rótulo da Senha" fallback="#64748b" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="password_text_color" label="Número da Senha" fallback="#0f172a" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="password_hint_color" label="Texto de Ajuda da Senha" fallback="#64748b" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="badge_background_color" label="Fundo do Selo (Pago…)" fallback="#22c55e" />
                <ColorField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="badge_text_color" label="Texto do Selo" fallback="#ffffff" />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Animação do Ícone de Confirmação</Label>
                  <Select value={step.success_animation || "pop"} onValueChange={(v) => updateStep(stepKey, { success_animation: v as StepConfig["success_animation"] })} disabled={disabled}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="pop">Surgir ampliando</SelectItem>
                      <SelectItem value="draw">Desenhar o check</SelectItem>
                      <SelectItem value="pulse">Pulsar</SelectItem>
                      <SelectItem value="none">Sem animação</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label>Animação de Carregamento</Label>
                  <Select value={step.loading_animation || "spin"} onValueChange={(v) => updateStep(stepKey, { loading_animation: v as StepConfig["loading_animation"] })} disabled={disabled}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="spin">Girar</SelectItem>
                      <SelectItem value="pulse">Pulsar</SelectItem>
                      <SelectItem value="none">Sem animação</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </AccordionContent>
          </AccordionItem>
        )}

        <AccordionItem value="buttons">
          <AccordionTrigger>Botões</AccordionTrigger>
          <AccordionContent className="pt-4 space-y-4">
            {isPayment ? (
              <>
                <BtnField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="primary_button" label="Botão Gerar Pagamento" fallback={defaultPaymentStepConfig.primary_button} />
                <BtnField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="pay_later_button" label="Botão Pagar no Local" fallback={defaultPaymentStepConfig.pay_later_button} />
                <BtnField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="back_button" label="Botão Fechar" fallback={defaultStepConfig.back_button} />
              </>
            ) : stepKey === "confirmation" ? (
              <>
                <BtnField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="pay_now_button" label="Botão Pagar Agora" fallback={defaultStepConfig.continue_button} />
                <BtnField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="home_button" label="Botão Voltar ao Início" fallback={defaultStepConfig.continue_button} />
              </>
            ) : (
              <>
                <BtnField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="continue_button" label={stepKey === "login" ? "Botão Confirmar / Entrar" : "Botão Continuar"} fallback={defaultStepConfig.continue_button} />
                <BtnField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="back_button" label="Botão Voltar" fallback={defaultStepConfig.back_button} />
                {stepKey === "login" && <BtnField safe={safe} updateStep={updateStep} disabled={disabled} stepKey={stepKey} field="secondary_button" label="Botão Criar Nova Conta" fallback={defaultStepConfig.secondary_button} />}
              </>
            )}
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    );
  };

  const stepKeys = Object.keys(STEP_LABELS) as Array<keyof StepsConfig>;

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">Configure a aparência de cada etapa do agendamento. Abrir um bloco mostra aquele step na pré-visualização.</p>
      {stepKeys.map((key) => (
        <div key={key} className={`border rounded-lg p-4 ${activeStep === key ? "border-primary ring-2 ring-primary/40 bg-primary/5" : ""}`}>
          {/* Só abrir o bloco (título ou acordeão) marca o step editado e
              mostra ele no preview; editar campos dentro não rola nada. */}
          <h3 className="text-sm font-bold text-foreground mb-3 cursor-pointer flex items-center gap-2" onClick={() => focusStep(key)}>
            {STEP_LABELS[key]}
            {activeStep === key && <span className="rounded-full bg-primary px-2 py-0.5 text-[11px] font-semibold text-primary-foreground">Editando</span>}
          </h3>
          {renderStepSettings(key)}
        </div>
      ))}
    </div>
  );
}
