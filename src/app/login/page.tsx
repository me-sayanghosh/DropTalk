import { redirect } from 'next/navigation';

export default function Page({ searchParams }: { searchParams?: { redirect?: string } }) {
  const next = typeof searchParams?.redirect === 'string' ? searchParams.redirect : '';
  redirect(next ? `/join?redirect=${encodeURIComponent(next)}` : '/join');
}
