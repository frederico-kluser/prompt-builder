import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Banner } from './primitives';
import type { StageTerminalRecommendation } from '../newRunRules';

/**
 * W1 — recomendação de rodar pelo terminal (acima do limite da aba, ou quando
 * o config usa a biblioteca de cenários, que a SPA não resolve).
 *
 * Mostra a MESMA frase da fonte única (`StageTerminalRecommendation.message`,
 * que já traz o comando), o comando copiável (`spaTerminalCommand`) e o botão
 * que baixa o config exportado — o arquivo do comando é o mesmo do «Exportar
 * JSON». Movimento zero: é um aviso acionável, não decoração; o botão de copiar
 * é nativo (o CopyButton do Motion UI depende do `useMotionUITransition` real e
 * quebra o render SSR dos testes do formulário, que mockam o tema com `{}`).
 */
export interface TerminalRecommendationProps {
  recommendation: StageTerminalRecommendation;
  /** Baixa o config configurado (o mesmo «Exportar JSON» da Nova Run). */
  onExport?: () => void;
  className?: string;
}

export function TerminalRecommendation({
  recommendation,
  onExport,
  className,
}: TerminalRecommendationProps) {
  const configFile = recommendation.configFile;
  const [copiado, setCopiado] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const rotulo = recommendation.reason === 'library' ? 'Biblioteca de cenários: rode pelo terminal' : 'Acima do limite da aba: rode pelo terminal';
  async function copiar() {
    try {
      await navigator.clipboard.writeText(recommendation.command);
      setCopiado(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopiado(false), 2000);
    } catch {
      setCopiado(false);
    }
  }
  return (
    <div data-terminal-recommendation="" className={className}>
      <Banner tone="warn" alert>
        <div className="flex flex-col gap-2">
          <p className="text-[13px] leading-relaxed">
            <strong>{rotulo}.</strong> {recommendation.message}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <code
              data-terminal-command=""
              className="min-w-0 flex-1 overflow-x-auto rounded-md bg-muted px-2.5 py-1.5 font-mono text-[13px] text-foreground"
            >
              {recommendation.command}
            </code>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void copiar()}
              aria-label="Copiar comando do terminal"
            >
              {copiado ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              <span aria-live="polite">{copiado ? 'Comando copiado' : 'Copiar comando'}</span>
            </Button>
          </div>
          {onExport && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onExport}
                aria-label={`Baixar o config exportado (${configFile})`}
              >
                <Download aria-hidden="true" />
                Baixar config ({configFile})
              </Button>
              <span className="text-[13px] text-muted-foreground">
                O arquivo é o mesmo do «Exportar JSON» — rode o comando com ele.
              </span>
            </div>
          )}
        </div>
      </Banner>
    </div>
  );
}
