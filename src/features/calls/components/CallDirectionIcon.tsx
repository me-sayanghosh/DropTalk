import { ArrowDownLeft, ArrowUpRight } from 'lucide-react';

interface CallDirectionIconProps {
  direction?: 'incoming' | 'outgoing' | string;
  status?: string;
}

export function CallDirectionIcon({ direction, status }: CallDirectionIconProps) {
  if (status === 'missed' || status === 'rejected') {
    return (
      <span className="call-dir-icon missed" title="Missed Call">
        <ArrowDownLeft size={14} strokeWidth={2.5} color="#EF4444" />
      </span>
    );
  }
  if (direction === 'incoming') {
    return (
      <span className="call-dir-icon incoming" title="Incoming Call">
        <ArrowDownLeft size={14} strokeWidth={2.5} color="#10B981" />
      </span>
    );
  }
  return (
    <span className="call-dir-icon outgoing" title="Outgoing Call">
      <ArrowUpRight size={14} strokeWidth={2.5} color="#3B82F6" />
    </span>
  );
}
