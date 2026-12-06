"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

/** Sidebar link that marks itself as the current page (aria-current), including sub-pages. */
export function NavLink({ href, children }: { href: string; children: React.ReactNode }) {
  const path = usePathname();
  const current = path === href || path.startsWith(`${href}/`);
  return (
    <Link href={href} aria-current={current ? "page" : undefined}>
      {children}
    </Link>
  );
}
