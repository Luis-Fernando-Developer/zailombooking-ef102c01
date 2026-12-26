import { useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Eye, Code, Save } from "lucide-react";

interface CodeEditorProps {
  code: string;
  onChange: (code: string) => void;
  onSave: () => void;
}

export function CodeEditor({ code, onChange, onSave }: CodeEditorProps) {
  const [showPreview, setShowPreview] = useState(false);

  const defaultCode = `<section class="py-16 bg-gradient-to-r from-primary/10 to-secondary/10">
  <div class="container mx-auto px-4">
    <div class="text-center mb-12">
      <h2 class="text-3xl font-bold text-gradient mb-4">
        Seção Personalizada
      </h2>
      <p class="text-muted-foreground max-w-2xl mx-auto">
        Adicione aqui seu conteúdo personalizado usando HTML e Tailwind CSS.
      </p>
    </div>
    
    <div class="grid grid-cols-1 md:grid-cols-3 gap-6">
      <div class="card-glow p-6 rounded-lg">
        <h3 class="text-xl font-semibold mb-3">Item 1</h3>
        <p class="text-muted-foreground">Descrição do item personalizado.</p>
      </div>
      <div class="card-glow p-6 rounded-lg">
        <h3 class="text-xl font-semibold mb-3">Item 2</h3>
        <p class="text-muted-foreground">Descrição do item personalizado.</p>
      </div>
      <div class="card-glow p-6 rounded-lg">
        <h3 class="text-xl font-semibold mb-3">Item 3</h3>
        <p class="text-muted-foreground">Descrição do item personalizado.</p>
      </div>
    </div>
  </div>
</section>`.trim();

  return (
    <Card className="w-full max-w-full min-w-0 overflow-hidden">
      <CardHeader className="px-4 sm:px-6">
        <CardTitle className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
          <span className="flex min-w-0 items-center gap-2 break-words text-lg leading-tight sm:text-xl">
            <Code className="h-5 w-5 shrink-0" />
            Editor de Código Personalizado
          </span>
          <div className="flex w-full gap-2 sm:w-auto">
            <Button
              size="sm"
              variant="outline"
              onClick={() => setShowPreview(!showPreview)}
            >
              <Eye className="w-4 h-4 mr-2" />
              {showPreview ? "Código" : "Preview"}
            </Button>
            <Button size="sm" onClick={onSave}>
              <Save className="w-4 h-4 mr-2" />
              Salvar
            </Button>
          </div>
        </CardTitle>
      </CardHeader>
      <CardContent className="min-w-0 px-4 sm:px-6">
        {!showPreview ? (
          <div className="space-y-4">
            <Textarea
              value={code || defaultCode}
              onChange={(e) => onChange(e.target.value)}
              placeholder={defaultCode}
              className="min-h-[320px] w-full min-w-0 resize-y overflow-x-auto whitespace-pre font-mono text-xs leading-relaxed sm:min-h-[400px] sm:text-sm" wrap="off" spellCheck={false}
            />
            <div className="text-xs text-muted-foreground space-y-1">
              <p>• Use HTML válido (não JSX/React)</p>
              <p>• Utilize classes do Tailwind CSS para estilização</p>
              <p>• Use "class" ao invés de "className"</p>
              <p>• Classes disponíveis: text-gradient, card-glow, btn-neon, animate-float</p>
            </div>
          </div>
        ) : (
          <div className="min-h-[320px] min-w-0 overflow-hidden rounded-lg border bg-muted/50 p-4 sm:min-h-[400px]">
            <div className="text-center text-muted-foreground">
              <p className="mb-2">Preview da Seção Personalizada</p>
              <p className="text-xs">
                O preview real será renderizado na landing page quando salvo
              </p>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}