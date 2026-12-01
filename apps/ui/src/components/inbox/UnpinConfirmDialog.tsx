import { useTranslation } from "react-i18next";

import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { setUi, unpinThread, useApp } from "@/lib/store/appStore";

/**
 * "Unpin thread?" for a device with "Confirm before unpinning" on, as T3
 * asks. Only the menus and the shortcut ask; Undo still follows the unpin.
 */
export function UnpinConfirmDialog() {
  const { t } = useTranslation("sidebar");
  const threadId = useApp((state) => state.ui.unpinConfirm);
  const title = useApp((state) => (threadId ? state.threads[threadId]?.title : undefined));
  return (
    <ConfirmDialog
      open={threadId !== null}
      tone="default"
      title={title ? t("unpinConfirm.title", { title }) : t("unpinConfirm.titleUntitled")}
      description={t("unpinConfirm.body")}
      confirmLabel={t("menu.unpin")}
      onOpenChange={(open) => {
        if (!open) setUi({ unpinConfirm: null });
      }}
      onConfirm={() => {
        if (threadId) void unpinThread(threadId);
      }}
    />
  );
}
