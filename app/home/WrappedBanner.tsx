// app/home/WrappedBanner.tsx
//
// The way into MBA Wrapped (/wrapped). Home renders it only for a student who has a
// row in public.wrapped, so whoever has a row sees it and nobody else does.
// Styled like Wrapped itself (flat lavender, black, yellow) rather than the portal's
// palette, so it reads as a different, fun thing.

import Link from 'next/link';

export default function WrappedBanner({ firstName }: { firstName: string }) {
  return (
    <Link
      href="/wrapped"
      className="group relative overflow-hidden rounded-card flex items-center justify-between gap-4 px-5 py-4 sm:px-6 sm:py-5 transition hover:-translate-y-0.5"
      style={{ background: '#a7a2ff', color: '#232323' }}
    >
      <span
        aria-hidden="true"
        className="absolute -right-10 -bottom-16 w-48 h-48 rounded-full"
        style={{
          background: 'repeating-radial-gradient(circle, #5a1fb5 0 10px, transparent 10px 20px)',
          opacity: 0.55
        }}
      />
      <span className="relative min-w-0">
        <span className="block text-xs font-bold uppercase tracking-wide">MBA 2025–27</span>
        <span className="block text-lg sm:text-xl font-black leading-tight">
          {firstName}, your MBA Wrapped is here
        </span>
        <span className="block text-sm font-semibold mt-0.5">Two years of classes, in about a minute.</span>
      </span>
      <span
        className="relative shrink-0 rounded-full px-4 py-2 text-sm font-bold transition group-hover:scale-105"
        style={{ background: '#232323', color: '#f3fb62' }}
      >
        Open ▸
      </span>
    </Link>
  );
}
