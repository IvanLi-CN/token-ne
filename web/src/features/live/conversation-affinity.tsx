import * as Dialog from "@radix-ui/react-dialog";
import type { RefObject } from "react";
import { useConversationAffinity } from "./conversation-affinity-data";
import {
  ConversationAffinityBody,
  ConversationAffinityHeader,
} from "./conversation-affinity-parts";

/** Conversation affinity is metadata-only: this drawer never renders bodies. */
export function ConversationAffinityDialog({
  downstreamKeyId,
  promptCacheKey,
  open,
  onOpenChange,
  restoreFocusTo,
}: {
  downstreamKeyId?: string | null;
  promptCacheKey?: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  restoreFocusTo?: RefObject<HTMLElement | null>;
}) {
  const affinity = useConversationAffinity({ downstreamKeyId, promptCacheKey, open });
  if (!affinity.key) return null;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content
          className="fixed inset-y-0 right-0 z-[90] w-full max-w-[620px] overflow-y-auto border-l border-border bg-surface px-5 py-6 text-fg shadow-xl sm:px-6"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            restoreFocusTo?.current?.focus();
          }}
        >
          <ConversationAffinityHeader promptCacheKey={promptCacheKey} />
          <ConversationAffinityBody affinity={affinity} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
