/** Small inline icon set (no icon dependency). */
type P = { className?: string };
const base = "h-5 w-5";
const svg = (path: React.ReactNode, className?: string) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={className ?? base} aria-hidden="true">
    {path}
  </svg>
);
export const IconSearch = ({ className }: P) => svg(<><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>, className);
export const IconBag = ({ className }: P) => svg(<><path d="M6 7h12l-1 13H7L6 7Z" /><path d="M9 7a3 3 0 0 1 6 0" /></>, className);
export const IconGrid = ({ className }: P) => svg(<><rect x="4" y="4" width="7" height="7" rx="1.5" /><rect x="13" y="4" width="7" height="7" rx="1.5" /><rect x="4" y="13" width="7" height="7" rx="1.5" /><rect x="13" y="13" width="7" height="7" rx="1.5" /></>, className);
export const IconList = ({ className }: P) => svg(<><path d="M9 6h11M9 12h11M9 18h11" /><path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01" /></>, className);
export const IconSun = ({ className }: P) =>
  svg(<><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>, className);
export const IconMoon = ({ className }: P) => svg(<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />, className);
export const IconInfo = ({ className }: P) => svg(<><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></>, className);
export const IconChevronLeft = ({ className }: P) => svg(<path d="m15 6-6 6 6 6" />, className);
export const IconChevronRight = ({ className }: P) => svg(<path d="m9 6 6 6-6 6" />, className);
export const IconCheck = ({ className }: P) => svg(<path d="m5 12 4.5 4.5L19 7" />, className);
export const IconX = ({ className }: P) => svg(<path d="M6 6l12 12M18 6 6 18" />, className);
export const IconMask = ({ className }: P) =>
  svg(<><path d="M3 8c3-1.5 6-1.5 9 0 3-1.5 6-1.5 9 0 0 6-3 9-6 9-1.5 0-2-1.5-3-1.5S10.5 17 9 17c-3 0-6-3-6-9Z" /><path d="M7.5 11h2M14.5 11h2" /></>, className);
export const IconAlert = ({ className }: P) => svg(<><path d="M12 4 2.5 20h19L12 4Z" /><path d="M12 10v4M12 17h.01" /></>, className);
export const IconTruck = ({ className }: P) => svg(<><path d="M3 7h11v9H3zM14 10h4l3 3v3h-7" /><circle cx="7" cy="17.5" r="1.5" /><circle cx="17" cy="17.5" r="1.5" /></>, className);
export const IconStore = ({ className }: P) => svg(<><path d="M4 10v10h16V10" /><path d="M3 10 5 4h14l2 6c0 1.7-1.3 3-3 3s-3-1.3-3-3c0 1.7-1.3 3-3 3s-3-1.3-3-3c0 1.7-1.3 3-3 3s-3-1.3-3-3Z" /></>, className);
export const IconUsers = ({ className }: P) =>
  svg(<><circle cx="9" cy="8" r="3.2" /><path d="M3 19c.6-3.2 3-5 6-5s5.4 1.8 6 5" /><path d="M15.5 5.2a3 3 0 0 1 0 5.6M17.5 14.3c1.8.6 3 2.2 3.5 4.7" /></>, className);
export const IconSettings = ({ className }: P) =>
  svg(<><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></>, className);
export const IconContacts = ({ className }: P) =>
  svg(<><rect x="4" y="3" width="15" height="18" rx="2" /><circle cx="11.5" cy="10" r="2.6" /><path d="M7.5 17c.6-2 2.1-3 4-3s3.4 1 4 3M19 7h2M19 12h2" /></>, className);
export const IconMegaphone = ({ className }: P) =>
  svg(<><path d="M4 10v4h3l7 4V6L7 10H4Z" /><path d="M17.5 9.5a3.5 3.5 0 0 1 0 5M7 14l1.5 5h2.5L9.8 14.6" /></>, className);
