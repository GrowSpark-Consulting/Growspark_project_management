import { Metadata } from 'next';

export const metadata: Metadata = { title: 'AI Usage' };

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
