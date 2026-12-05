// The one-time tip that teaches the palette's shortcut. There's no search button: the
// shortcut is the way in, so it has to be shown once. Gone after "Got it" or the first
// time the palette opens; the user menu keeps a "Search & commands" item after that.
import { useLocation } from 'react-router-dom';
import { usePalette } from './PaletteContext';

export default function PaletteHint() {
  const palette = usePalette();
  const { pathname } = useLocation();
  // Not over sign-in or first-run setup.
  if (!palette.showHint || palette.isOpen || pathname.startsWith('/onboarding')) return null;
  const isMac = palette.shortcutLabel.startsWith('⌘');
  return (
    <div className="cmdk-hint-tip" role="status">
      <i className="ti ti-sparkles cmdk-hint-tip-icon" />
      <span>
        Press{' '}
        {isMac ? <><kbd className="cmdk-kbd">⌘</kbd><kbd className="cmdk-kbd">K</kbd></> : <><kbd className="cmdk-kbd">Ctrl</kbd><kbd className="cmdk-kbd">K</kbd></>}
        {' '}to search anything or run any action
      </span>
      <button type="button" className="cmdk-hint-try" onClick={() => palette.open()}>Try it</button>
      <button type="button" className="cmdk-hint-close" aria-label="Dismiss" onClick={palette.dismissHint}><i className="ti ti-x" /></button>
    </div>
  );
}
