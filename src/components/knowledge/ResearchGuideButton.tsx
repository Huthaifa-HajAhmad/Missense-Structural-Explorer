import { Suspense, useState } from 'react';
import { BookOpen } from 'lucide-react';
import { lazyWithRetry } from '../../lib/utils';

const ResearchGuideDrawerLazy = lazyWithRetry(() => import('./ResearchGuideDrawer'), 'ResearchGuideDrawer');

export function ResearchGuideButton({ topic, label = 'Reading guide', iconOnly = false, className = 'rgd-trigger', context }: {
  topic: string; label?: string; iconOnly?: boolean; className?: string; context?: string;
}) {
  const [open, setOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  return <><button type="button" className={className} data-explanation-topic={topic} aria-label={label} title={iconOnly ? label : undefined} aria-haspopup="dialog" onClick={() => { setHasOpened(true); setOpen(true); }}>
    <BookOpen size={16} aria-hidden="true" />{!iconOnly && <span>{label}</span>}
  </button>{(hasOpened || open) && <Suspense fallback={null}><ResearchGuideDrawerLazy isOpen={open} topic={topic} context={context} onClose={() => setOpen(false)} /></Suspense>}</>;
}
