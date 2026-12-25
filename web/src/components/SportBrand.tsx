import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement>;

export function BrandLogo({ className = 'h-8 w-8' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 40 40"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <rect width="40" height="40" rx="11" fill="#0f172a" stroke="#10b981" strokeOpacity="0.45" strokeWidth="1.5" />
      <circle cx="20" cy="20" r="11.5" fill="#10b981" />
      <path
        d="M14 13.5c3.6 3.6 3.6 9.4 0 13M26 13.5c-3.6 3.6-3.6 9.4 0 13"
        stroke="#042f2e"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <path d="M20 9.5v21" stroke="#065f46" strokeWidth="1.3" strokeDasharray="2.5 2.5" />
    </svg>
  );
}

const TEAM_PALETTES: Array<{ bg: string; ring: string; text: string }> = [
  { bg: 'from-sky-500/25 to-blue-700/35', ring: 'border-sky-400/50', text: 'text-sky-200' },
  { bg: 'from-amber-500/25 to-orange-600/35', ring: 'border-amber-400/50', text: 'text-amber-200' },
  { bg: 'from-emerald-500/25 to-teal-700/35', ring: 'border-emerald-400/50', text: 'text-emerald-200' },
  { bg: 'from-rose-500/25 to-pink-700/35', ring: 'border-rose-400/50', text: 'text-rose-200' },
];

function getTeamCode(teamName: string): string {
  const words = teamName
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return teamName.slice(0, 2).toUpperCase() || 'TM';
}

function getTeamPalette(teamName: string) {
  const lower = teamName.toLowerCase();
  if (lower.includes('mumbai') || lower.includes('ind')) return TEAM_PALETTES[0];
  if (lower.includes('chennai') || lower.includes('aus')) return TEAM_PALETTES[1];
  let hash = 0;
  for (let i = 0; i < teamName.length; i += 1) {
    hash = (hash * 31 + teamName.charCodeAt(i)) | 0;
  }
  return TEAM_PALETTES[Math.abs(hash) % TEAM_PALETTES.length];
}

export function TeamCrest({
  teamName,
  size = 'md',
}: {
  teamName: string;
  size?: 'sm' | 'md' | 'lg';
}) {
  const palette = getTeamPalette(teamName);
  const code = getTeamCode(teamName);
  const dims =
    size === 'sm'
      ? 'h-7 w-7 text-[10px]'
      : size === 'lg'
        ? 'h-11 w-11 text-xs'
        : 'h-9 w-9 text-[11px]';

  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-xl border bg-gradient-to-br font-extrabold tracking-wide shadow-sm ${dims} ${palette.bg} ${palette.ring} ${palette.text}`}
    >
      {code}
    </span>
  );
}

export function IconHome(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M3 10.5L12 3l9 7.5V20a1 1 0 01-1 1h-5v-6H9v6H4a1 1 0 01-1-1v-9.5z" />
    </svg>
  );
}

export function IconBroadcast(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" {...props}>
      <circle cx="12" cy="12" r="2.5" fill="currentColor" />
      <path strokeLinecap="round" d="M7.5 16.5a6.4 6.4 0 010-9M16.5 7.5a6.4 6.4 0 010 9M4.5 19.5a10.6 10.6 0 010-15M19.5 4.5a10.6 10.6 0 010 15" />
    </svg>
  );
}

export function IconChart(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M4 20h16M7 16v-5M12 16V7M17 16v-8" />
    </svg>
  );
}

export function IconBolt(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" />
    </svg>
  );
}

export function IconTrophy(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M8 21h8M12 17v4M6 4h12v5a6 6 0 01-12 0V4zM6 6H4a2 2 0 00-2 2v1a3 3 0 003 3h1M18 6h2a2 2 0 012 2v1a3 3 0 01-3 3h-1" />
    </svg>
  );
}

export function IconChat(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z" />
    </svg>
  );
}

export function IconSparkles(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3zM19 16l.8 2 .8.8-2 .8L19 22l-.8-2-2-.8 2-.8.8-2z" />
    </svg>
  );
}

export function IconMic(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" {...props}>
      <rect x="9" y="2" width="6" height="11" rx="3" />
      <path strokeLinecap="round" d="M5 10a7 7 0 0014 0M12 17v4M8 21h8" />
    </svg>
  );
}

export function IconBell(props: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" {...props}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M15 17h5l-1.4-1.4A2 2 0 0118 14.2V11a6 6 0 10-12 0v3.2c0 .5-.2 1-.6 1.4L4 17h5m6 0a3 3 0 11-6 0" />
    </svg>
  );
}
