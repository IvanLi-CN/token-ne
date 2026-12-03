import { useId } from "react";
import { Button } from "../../components/primitives";
import { Tooltip } from "../../components/tooltip";

export function BlockedButton({
  label,
  reason,
  onClick,
}: {
  label: string;
  reason?: string;
  onClick: React.MouseEventHandler<HTMLButtonElement>;
}) {
  const id = useId();
  const button = (
    <Button
      variant="secondary"
      disabled={!!reason}
      aria-describedby={reason ? id : undefined}
      onClick={onClick}
    >
      {label}
    </Button>
  );
  if (!reason) return button;
  return (
    <Tooltip content={reason}>
      <span className="blocked-action">
        {button}
        <span id={id} className="visually-hidden">
          {reason}
        </span>
      </span>
    </Tooltip>
  );
}
