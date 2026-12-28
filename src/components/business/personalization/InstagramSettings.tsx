import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Instagram, RefreshCw, TriangleAlert } from "lucide-react";
import { ColorPicker } from "../ColorPicker";
import { TypographySettings } from "./TypographySettings";
import { defaultTypography } from "./types";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Slider } from "@/components/ui/slider";
import { supabase } from "@/lib/supabaseClient";
import {
  INSTAGRAM_POSITION_OPTIONS,
  INSTAGRAM_REFRESH_OPTIONS,
  parseInstagramUsername,
  sanitizeInstagramFeed,
  validInstagramUsername,
  type InstagramFeedConfig,
} from "@/lib/instagramFeed";

interface Props {
  config: InstagramFeedConfig;
  onChange: (val: InstagramFeedConfig) => void;
  disabled?: boolean;
  companyId: string;
}

// Erro da busca sempre em português, sem código cru na tela.
function instagramErrorText(raw: string): string {
  const v = String(raw || "");
  if (/perfil_nao_encontrado|not[_ ]?found|404/i.test(v))
    return "Não conseguimos buscar esse perfil agora. Confira se o @ está certo e se o perfil é público; tentaremos de novo automaticamente e os posts salvos continuam no ar.";
  if (/429|limit|login|401|403/i.test(v))
    return "O Instagram limitou a busca agora. Os posts salvos continuam no ar e tentaremos de novo automaticamente.";
  if (/^[a-z0-9_]+$/i.test(v.trim()))
    return "A última busca não conseguiu atualizar. Os posts salvos continuam no ar e tentaremos de novo automaticamente.";
  return v;
}

export function InstagramSettings({ config, onChange, disabled, companyId }: Props) {
  // Rascunho livre: username/title guardam o texto cru digitado. Sanitizar
  // a cada tecla apagava o campo ao digitar caractere especial no meio do
  // perfil (ex.: o "." de "minha.empresa" ou do link). Normalizar só no
  // blur (perfil válido) e ao salvar (sanitizeInstagramFeed no pai).
  const sanitized = sanitizeInstagramFeed(config);
  const cfg: InstagramFeedConfig = {
    ...sanitized,
    username: typeof config?.username === "string" ? config.username : sanitized.username,
    title: typeof config?.title === "string" ? config.title : sanitized.title,
  };
  const [profileInput, setProfileInput] = useState(() => {
    const raw = cfg.username || "";
    return raw && !raw.includes("/") && !raw.startsWith("@") ? `@${raw}` : raw;
  });
  const [status, setStatus] = useState<{ fetched_at: string | null; last_error: string | null; posts: number } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState("");

  const loadStatus = async () => {
    const { data } = await supabase
      .from("company_instagram_feed")
      .select("fetched_at,last_error,posts")
      .eq("company_id", companyId)
      .maybeSingle();
    if (data) {
      setStatus({
        fetched_at: (data as any).fetched_at,
        last_error: (data as any).last_error,
        posts: Array.isArray((data as any).posts) ? (data as any).posts.length : 0,
      });
    }
  };
  useEffect(() => { loadStatus(); }, [companyId]);

  const parsed = parseInstagramUsername(profileInput);
  const profileInvalid = profileInput.trim() !== "" && !validInstagramUsername(parsed);

  const set = (patch: Partial<InstagramFeedConfig>) => onChange({ ...cfg, ...patch });

  const refreshNow = async () => {
    setRefreshing(true);
    setRefreshMsg("");
    try {
      const { data, error } = await supabase.functions.invoke("instagram-feed", {
        body: { company_id: companyId, force: true },
      });
      if (error) throw error;
      if ((data as any)?.error) setRefreshMsg(instagramErrorText((data as any).error));
      else if ((data as any)?.refreshed) setRefreshMsg("Feed atualizado com os posts mais recentes.");
      else setRefreshMsg("Atualização recente demais: aguarde alguns minutos para buscar de novo.");
      await loadStatus();
    } catch {
      setRefreshMsg("Não foi possível atualizar agora. Os últimos posts salvos continuam na landing.");
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3 rounded-xl border p-4">
        <div>
          <h3 className="flex items-center gap-2 font-semibold">
            <Instagram className="h-5 w-5" /> Feed do Instagram
          </h3>
          <p className="text-sm text-muted-foreground">
            Mostra os 9 posts mais recentes do perfil público da empresa na landing page,
            em grade própria com animação ao passar o mouse ou tocar.
          </p>
        </div>
        <Switch
          disabled={disabled}
          checked={cfg.enabled}
          onCheckedChange={(v) => set({ enabled: v })}
          aria-label="Ativar feed do Instagram"
        />
      </div>

      <div className="space-y-1">
        <Label>Perfil do Instagram</Label>
        <Input
          disabled={disabled}
          value={profileInput}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => {
            // Digitação livre: nada é apagado nem normalizado aqui.
            setProfileInput(e.target.value);
            set({ username: e.target.value });
          }}
          onBlur={() => {
            const username = parseInstagramUsername(profileInput);
            if (validInstagramUsername(username)) {
              setProfileInput(`@${username}`);
              set({ username });
            }
            // Inválido: mantém o texto para a pessoa corrigir, sem apagar.
          }}
          placeholder="@suaempresa ou instagram.com/suaempresa"
        />
        {profileInvalid && (
          <p className="text-sm text-destructive">
            Perfil inválido. Cole o @ ou o link do perfil público da empresa.
          </p>
        )}
        <p className="text-sm text-muted-foreground">
          O perfil precisa ser público. Não precisa conectar conta nem senha.
        </p>
        {cfg.enabled && !validInstagramUsername(parsed) && !profileInvalid && (
          <p className="text-sm text-amber-700 dark:text-amber-300">
            Feed ativado: informe o perfil acima para poder salvar.
          </p>
        )}
      </div>

      <div className="space-y-1">
        <Label>Título da seção</Label>
        <Input
          disabled={disabled}
          maxLength={80}
          value={cfg.title || ""}
          onChange={(e) => set({ title: e.target.value })}
          placeholder="Siga a gente no Instagram"
        />
      </div>


      <Accordion type="single" collapsible className="w-full">
        <AccordionItem value="appearance">
          <AccordionTrigger>Aparência da Seção</AccordionTrigger>
          <AccordionContent className="space-y-4 pt-4">
            <ColorPicker
              type={cfg.background_type || "solid"}
              solidColor={cfg.background_color || "#f8fafc"}
              gradientSettings={cfg.background_gradient || { type: "linear", angle: 135, colors: ["#ffffff", "#f8fafc"] }}
              onTypeChange={(type) => set({ background_type: type })}
              onSolidColorChange={(color) => set({ background_color: color })}
              onGradientChange={(gradient) => set({ background_gradient: gradient })}
              label="Fundo da Seção"
            />
            <TypographySettings
              label="Título da Seção (fonte, tamanho, cor e alinhamento)"
              config={cfg.title_typography || { ...defaultTypography, size: 32, weight: "700", alignment: "center", color: "#111827" }}
              onChange={(val) => set({ title_typography: val as any })}
              showText={false}
              disabled={disabled}
            />
          </AccordionContent>
        </AccordionItem>
        <AccordionItem value="photos">
          <AccordionTrigger>Borda das Fotos</AccordionTrigger>
          <AccordionContent className="space-y-4 pt-4">
            <div className="flex items-center justify-between gap-3">
              <Label>Exibir borda nas fotos</Label>
              <Switch disabled={disabled} checked={!!cfg.photo_border_enabled}
                onCheckedChange={(v) => set({ photo_border_enabled: v })} aria-label="Exibir borda nas fotos" />
            </div>
            {cfg.photo_border_enabled && (<>
              <div className="space-y-1">
                <Label>Cor da borda</Label>
                <Input type="color" disabled={disabled}
                  value={/^#[0-9a-fA-F]{6}$/.test(cfg.photo_border_color || "") ? cfg.photo_border_color : "#e2e8f0"}
                  onChange={(e) => set({ photo_border_color: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label>Espessura da borda: {cfg.photo_border_width ?? 1}px</Label>
                <Slider disabled={disabled} value={[cfg.photo_border_width ?? 1]} min={0} max={12} step={1}
                  onValueChange={([v]) => set({ photo_border_width: v })} />
              </div>
            </>)}
            <div className="space-y-1">
              <Label>Arredondamento das fotos: {cfg.photo_border_radius ?? 12}px</Label>
              <Slider disabled={disabled} value={[cfg.photo_border_radius ?? 12]} min={0} max={48} step={1}
                onValueChange={([v]) => set({ photo_border_radius: v })} />
            </div>
          </AccordionContent>
        </AccordionItem>
        <AccordionItem value="animation">
          <AccordionTrigger>Animação ao Rolar a Página</AccordionTrigger>
          <AccordionContent className="space-y-4 pt-4">
            <div className="space-y-2">
              <Label>Efeito de entrada e saída das fotos</Label>
              <div className="flex flex-wrap gap-2">
                {([["none","Sem animação"],["fade","Aparecer"],["fade_up","Subir aparecendo"],["zoom","Ampliar"],["slide_left","Da esquerda"],["slide_right","Da direita"]] as const).map(([value,label]) => (
                  <Button key={value} type="button" disabled={disabled}
                    variant={(cfg.animation_effect ?? "fade_up") === value ? "default" : "outline"}
                    onClick={() => set({ animation_effect: value })}>{label}</Button>
                ))}
              </div>
              <p className="text-sm text-muted-foreground">Cada foto anima uma depois da outra. Quem ativou “reduzir movimento” no aparelho vê a grade sem animação.</p>
            </div>
            {(cfg.animation_effect ?? "fade_up") !== "none" && (<>
              <div className="space-y-1">
                <Label>Duração de cada foto: {cfg.animation_duration_ms ?? 600}ms</Label>
                <Slider disabled={disabled} value={[cfg.animation_duration_ms ?? 600]} min={100} max={2000} step={50}
                  onValueChange={([v]) => set({ animation_duration_ms: v })} />
              </div>
              <div className="space-y-1">
                <Label>Atraso entre uma foto e outra: {cfg.animation_stagger_ms ?? 80}ms</Label>
                <Slider disabled={disabled} value={[cfg.animation_stagger_ms ?? 80]} min={0} max={400} step={10}
                  onValueChange={([v]) => set({ animation_stagger_ms: v })} />
              </div>
              <div className="flex items-center justify-between gap-3">
                <div>
                  <Label>Repetir ao rolar de volta</Label>
                  <p className="text-sm text-muted-foreground">Ligado: as fotos saem ao rolar para fora e entram de novo ao voltar. Desligado: anima só na primeira vez.</p>
                </div>
                <Switch disabled={disabled} checked={cfg.animation_repeat !== false}
                  onCheckedChange={(v) => set({ animation_repeat: v })} aria-label="Repetir animação ao rolar de volta" />
              </div>
            </>)}
          </AccordionContent>
        </AccordionItem>
      </Accordion>

      <div className="space-y-2">
        <Label>Onde mostrar a grade na landing</Label>
        <div className="flex flex-wrap gap-2">
          {INSTAGRAM_POSITION_OPTIONS.map((option) => (
            <Button
              key={option.value}
              type="button"
              variant={cfg.position === option.value ? "default" : "outline"}
              disabled={disabled}
              onClick={() => set({ position: option.value })}
            >
              {option.label}
            </Button>
          ))}
        </div>
        <p className="text-sm text-muted-foreground">
          Ordem da landing: abertura, Serviços, Profissionais, Sobre, formulário de contato e rodapé.
        </p>
      </div>

      <div className="space-y-2">
        <Label>Atualizar os posts a cada</Label>
        <div className="flex flex-wrap gap-2">
          {INSTAGRAM_REFRESH_OPTIONS.map((hours) => (
            <Button
              key={hours}
              type="button"
              variant={cfg.refresh_hours === hours ? "default" : "outline"}
              disabled={disabled}
              onClick={() => set({ refresh_hours: hours })}
            >
              {hours} horas{hours === 12 ? " (recomendado)" : ""}
            </Button>
          ))}
        </div>
        <p className="flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            Quanto menor o intervalo, maior a chance de o Instagram limitar a busca dos posts.
            Se isso acontecer, a landing continua mostrando os últimos posts salvos e o sistema
            tenta de novo mais tarde, sem apagar a grade.
          </span>
        </p>
      </div>

      {cfg.enabled && (
        <div className="space-y-2 rounded-xl border p-4">
          <p className="text-sm text-muted-foreground">
            {status?.fetched_at
              ? `Última atualização: ${new Date(status.fetched_at).toLocaleString("pt-BR")} · ${status.posts} post(s) na grade.`
              : "Os posts aparecem na landing depois da primeira busca (ao salvar, na visita à página ou no botão abaixo)."}
          </p>
          {status?.last_error && (
            <p className="text-sm text-destructive">
              {instagramErrorText(status.last_error)}
            </p>
          )}
          <Button type="button" variant="outline" disabled={disabled || refreshing} onClick={refreshNow}>
            <RefreshCw className={`mr-2 h-4 w-4 ${refreshing ? "animate-spin" : ""}`} />
            {refreshing ? "Buscando posts..." : "Atualizar agora"}
          </Button>
          {refreshMsg && <p className="text-sm">{refreshMsg}</p>}
          <p className="text-xs text-muted-foreground">
            Salve a personalização antes de atualizar, para valer o perfil e o intervalo novos.
          </p>
        </div>
      )}
    </div>
  );
}
