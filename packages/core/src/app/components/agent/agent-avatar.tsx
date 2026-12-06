import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';

type AgentAvatarProps = {
  name: string;
  avatarUrl?: string;
  className?: string;
};

/** A hosted agent's face, with its initials until (or unless) the picture loads. */
export function AgentAvatar({ name, avatarUrl, className }: AgentAvatarProps) {
  const initials = name
    .split(/\s+/)
    .map((part) => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
  return (
    <Avatar size="sm" className={className}>
      {avatarUrl && <AvatarImage src={avatarUrl} alt="" />}
      <AvatarFallback>{initials}</AvatarFallback>
    </Avatar>
  );
}
