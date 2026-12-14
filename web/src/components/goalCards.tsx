// Objetivos do fluxo guiado (cards do `/welcome` e do passo "Objetivo").
//
// W2 (roadmap) — extraído de `GuidedSetup.tsx` para o `/welcome` (FirstRun, no
// chunk de entrada) não puxar o formulário inteiro + `arenaForm` + validador
// de arena-config@1 só para desenhar 3 cartões. `GuidedSetup` re-exporta
// `GOALS`/`GoalCard`/`GuidedGoal` (os testes e a UI seguem importando de lá).
import { Check, Copy, Scale, TrendingUp, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { RunMode } from '../api';

export interface GuidedGoal {
  id: RunMode;
  icon: LucideIcon;
  title: string;
  /** A pergunta do usuário, nas palavras dele. */
  question: string;
  /** O que roda, em 1 linha. */
  detail: string;
}

/** Os objetivos do fluxo guiado — o `id` é o modo do benchmark. */
export const GOALS: GuidedGoal[] = [
  {
    id: 'compare',
    icon: Scale,
    title: 'Comparar modelos',
    question: 'Qual modelo responde melhor ao meu caso?',
    detail: 'Vários modelos respondem aos mesmos cenários; um juiz decide quem foi melhor em cada um.',
  },
  {
    id: 'variation',
    icon: Copy,
    title: 'Testar o meu prompt',
    question: 'Esta versão do prompt é melhor que a atual?',
    detail: 'Um modelo responde com várias versões do system prompt; o juiz diz qual resolve melhor.',
  },
  {
    id: 'training',
    icon: TrendingUp,
    title: 'Treinar um prompt',
    question: 'Melhore o meu prompt automaticamente.',
    // web-code#8: o teste cego (holdout) só existe com ≥ 20 cenários (piso de 10 reservados).
    detail: 'O prompt evolui rodada a rodada, com campeã só quando há ganho real; com 20+ cenários, termina num teste cego.',
  },
];

export function GoalCard({
  goal,
  selected,
  onPick,
}: {
  goal: GuidedGoal;
  selected: boolean;
  onPick: () => void;
}) {
  const Icon = goal.icon;
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onPick}
      className={cn(
        'flex flex-col gap-1.5 rounded-xl p-4 text-left ring-1 transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50',
        selected
          ? 'bg-primary/10 ring-primary'
          : 'bg-card ring-foreground/10 hover:ring-foreground/25',
      )}
    >
      <span className="flex items-center gap-2.5">
        <span
          className={cn(
            'grid size-7 shrink-0 place-items-center rounded-lg',
            selected ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground',
          )}
        >
          <Icon className="size-4" aria-hidden="true" />
        </span>
        <span className="font-heading text-sm font-medium">{goal.title}</span>
        {selected && <Check className="ml-auto size-4 text-primary" aria-hidden="true" />}
      </span>
      <span className="text-[13px] font-medium text-foreground">{goal.question}</span>
      <span className="text-[13px] leading-relaxed text-muted-foreground">{goal.detail}</span>
    </button>
  );
}
