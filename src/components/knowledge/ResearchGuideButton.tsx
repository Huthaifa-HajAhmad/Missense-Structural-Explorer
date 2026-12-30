import { Suspense, useCallback, useState } from 'react';
import { BookOpen } from 'lucide-react';
import { ErrorBoundary } from '../ErrorBoundary';
import { lazyWithRetry } from '../../lib/utils';

let researchGuideDrawerImport: Promise<typeof import('./ResearchGuideDrawer')> | null = null;
const loadResearchGuideDrawer = () =>
  (researchGuideDrawerImport ??= import('./ResearchGuideDrawer').catch((err) => {
    researchGuideDrawerImport = null;
    throw err;
  }));
let ResearchGuideDrawerLazy = lazyWithRetry(loadResearchGuideDrawer, 'ResearchGuideDrawer');

export function ResearchGuideButton({ topic, label = 'Reading guide', iconOnly = false, className = 'rgd-trigger', context }: {
  topic: string; label?: string; iconOnly?: boolean; className?: string; context?: string;
}) {
  const [open, setOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const handleError = useCallback(() => {
    ResearchGuideDrawerLazy = lazyWithRetry(loadResearchGuideDrawer, 'ResearchGuideDrawer');
    setHasOpened(false);
    setOpen(false);
    setAttempt((n) => n + 1);
  }, []);

  return <><button type="button" className={className} data-explanation-topic={topic} aria-label={label} title={iconOnly ? label : undefined} aria-haspopup="dialog" onClick={() => { setHasOpened(true); setOpen(true); }}>
    <BookOpen size={16} aria-hidden="true" />{!iconOnly && <span>{label}</span>}
  </button>{(hasOpened || open) && (
    <ErrorBoundary key={`research-guide-${attempt}`} name="Research Guide Drawer" fallback={<></>} onError={handleError}>
      <Suspense fallback={open ? <span role="status" aria-live="polite" className="sr-only">Loading reading guide…</span> : null}>
        <ResearchGuideDrawerLazy isOpen={open} topic={topic} context={context} onClose={() => setOpen(false)} />
      </Suspense>
    </ErrorBoundary>
  )}</>;
}
