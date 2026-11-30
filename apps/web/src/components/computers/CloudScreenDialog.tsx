import { Button, Dialog, DialogContent, DialogHeader, DialogTitle } from "@rakazo/ui-web";
import { ExternalLink, Monitor, RefreshCw } from "lucide-react";
import { useState } from "react";

export function CloudScreenDialog({
  open,
  onOpenChange,
  machineName,
  guiUrl,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  machineName: string;
  guiUrl: string;
}) {
  const [reloadNonce, setReloadNonce] = useState(0);
  if (!open) return null;

  const frameUrl = `${guiUrl}${guiUrl.includes("?") ? "&" : "?"}_r=${reloadNonce}`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        className="flex h-[84vh] max-w-[92vw] flex-col gap-3 p-4 sm:max-w-[1160px]"
        data-testid="cloud-screen-dialog"
      >
        <DialogHeader className="flex flex-row items-center justify-between gap-2 space-y-0 pr-8">
          <DialogTitle className="flex items-center gap-2 text-[14px]">
            <Monitor className="size-4 text-sky-500" />
            <span>{machineName} · 云电脑桌面</span>
          </DialogTitle>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setReloadNonce((n) => n + 1)}
            >
              <RefreshCw className="mr-1 size-3" />
              重连画面
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => window.open(guiUrl, "_blank", "noopener,noreferrer")}
            >
              <ExternalLink className="mr-1 size-3" />
              新窗口打开
            </Button>
          </div>
        </DialogHeader>
        <div className="relative min-h-0 flex-1 overflow-hidden rounded-lg border border-border bg-black">
          <iframe
            key={frameUrl}
            src={frameUrl}
            title={`${machineName} Cloud Desktop`}
            className="size-full border-0"
            allow="clipboard-read; clipboard-write"
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
