"use client";

import React, { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Upload, FileAudio, XCircle, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import axios from "axios";

const REQUEST_TIMEOUT_MS = 15_000;
const STALL_TIMEOUT_MS = 30_000;

function extractErrorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    if (err.code === "ECONNABORTED") {
      return "Request timed out. Please try again.";
    }
    const data = err.response?.data;
    if (data && typeof data === "object") {
      if ("error" in data && typeof data.error === "string" && data.error) {
        return data.error;
      }
      if (
        "message" in data &&
        typeof data.message === "string" &&
        data.message
      ) {
        return data.message;
      }
    } else if (typeof data === "string" && data.trim()) {
      return data;
    }
    if (err.response?.status) {
      return `Upload failed (HTTP ${err.response.status}).`;
    }
    if (err.code === "ERR_NETWORK") {
      return "Network error while uploading to storage. Check your connection or browser Shields/extensions.";
    }
    return err.message || "Upload failed";
  }
  return err instanceof Error ? err.message : "Upload failed";
}

type MediaItem = {
  id: string;
  title: string;
  status:
    | "pending"
    | "transcribing"
    | "generating"
    | "saving"
    | "completed"
    | "failed";
  created_at: string;
};

export function UploadDialog({
  onUploadSuccess,
  onUploadError,
  onUploadResolved,
}: {
  onUploadSuccess?: (newItem: MediaItem) => void;
  onUploadError?: (tempId: string) => void;
  onUploadResolved?: (tempId: string, realId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadStage, setUploadStage] = useState<
    "idle" | "preparing" | "uploading"
  >("idle");
  const [progress, setProgress] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (uploading) {
        e.preventDefault();
      }
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [uploading]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && uploading) {
      abortRef.current?.abort();
    }
    if (!nextOpen) {
      setFile(null);
      setUploadError(null);
      setProgress(0);
    }
    setOpen(nextOpen);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const droppedFile = e.dataTransfer.files[0];
    if (droppedFile) {
      setFile(droppedFile);
    }
  };

  const handleCancel = () => {
    handleOpenChange(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) return;

    setUploading(true);
    setUploadStage("preparing");
    setUploadError(null);
    setProgress(0);

    const controller = new AbortController();
    abortRef.current = controller;

    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const clearStallTimer = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    };
    const resetStallTimer = () => {
      clearStallTimer();
      stallTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, STALL_TIMEOUT_MS);
    };

    try {
      const urlRes = await axios.post(
        "/api/upload-url",
        {
          fileName: file.name,
          fileSize: file.size,
          fileType: file.type,
        },
        {
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          timeout: REQUEST_TIMEOUT_MS,
        },
      );

      if (urlRes.data?.error) {
        throw new Error(urlRes.data.error || "Failed to get upload URL");
      }

      const {
        signedUrl,
        storagePath,
      }: { signedUrl: string; storagePath: string } = urlRes.data;

      setUploadStage("uploading");
      resetStallTimer();

      await axios.put(signedUrl, file, {
        headers: { "Content-Type": file.type || "application/octet-stream" },
        signal: controller.signal,
        onUploadProgress: (progressEvent) => {
          resetStallTimer();
          if (progressEvent.total) {
            setProgress(
              Math.min(
                100,
                Math.round((progressEvent.loaded * 100) / progressEvent.total),
              ),
            );
          }
        },
      });

      clearStallTimer();

      const tempId = crypto.randomUUID();

      onUploadSuccess?.({
        id: tempId,
        title: file.name,
        status: "pending",
        created_at: new Date().toISOString(),
      });
      setOpen(false);
      setFile(null);
      setProgress(0);

      axios
        .post(
          "/api/upload-complete",
          { storagePath },
          {
            headers: { "Content-Type": "application/json" },
            timeout: REQUEST_TIMEOUT_MS,
          },
        )
        .then((res) => {
          if (res.data?.error) {
            console.error("Upload complete failed:", res.data.error);
            onUploadError?.(tempId);
            return;
          }
          onUploadResolved?.(tempId, res.data.mediaId);
        })
        .catch((err) => {
          console.error("Upload complete failed:", err);
          onUploadError?.(tempId);
        });
    } catch (err) {
      if (axios.isCancel(err)) {
        if (timedOut) {
          setUploadError(
            "Upload stalled with no progress for 30s. Check your connection and try again.",
          );
        }
        return;
      }
      setUploadError(extractErrorMessage(err));
    } finally {
      clearStallTimer();
      abortRef.current = null;
      setUploading(false);
      setUploadStage("idle");
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger render={<Button className="gap-1.5" />}>
        <Upload className="size-4" />
        Upload media
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Upload media</DialogTitle>
          <DialogDescription>
            Upload a podcast, meeting recording, or lecture. We support MP3,
            MP4, WAV, and more up to 50mb.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit}>
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (!uploading) setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              if (uploading) {
                e.preventDefault();
                return;
              }
              handleDrop(e);
            }}
            onClick={() => {
              if (!uploading) inputRef.current?.click();
            }}
            className={cn(
              "flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed p-6 text-center transition-all duration-200 sm:p-10",
              uploading ? "cursor-not-allowed opacity-70" : "cursor-pointer",
              dragOver
                ? "border-accent bg-accent/5"
                : "border-border hover:border-border",
            )}
          >
            <input
              ref={inputRef}
              type="file"
              name="mediaFile"
              accept="audio/*,video/*"
              className="hidden"
              disabled={uploading}
              onChange={(e) => setFile(e.target.files?.[0] || null)}
            />
            {file ? (
              <>
                <FileAudio className="size-8 text-accent" />
                <div>
                  <p className="text-sm font-medium">{file.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {(file.size / 1024 / 1024).toFixed(1)} MB
                  </p>
                </div>
              </>
            ) : (
              <>
                <Upload className="size-8 text-muted-foreground" />
                <div>
                  <p className="text-sm font-medium">
                    Drop a file here or click to browse
                  </p>
                  <p className="text-xs text-muted-foreground">
                    MP3, MP4, WAV, MOV up to 50mb
                  </p>
                </div>
              </>
            )}
          </div>

          {uploadError && (
            <div className="mt-3 flex items-center gap-2 text-xs text-destructive">
              <XCircle className="size-3.5" />
              {uploadError || "Upload failed"}
            </div>
          )}

          <div className="mt-4 flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={handleCancel}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={!file || uploading}>
              {uploading ? (
                <>
                  <Loader2 className="mr-1.5 size-4 animate-spin" />
                  {uploadStage === "preparing"
                    ? "Preparing..."
                    : "Uploading..."}
                </>
              ) : (
                "Upload"
              )}
            </Button>
          </div>
          {uploading && (
            <div className="mt-3 space-y-1.5">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  {uploadStage === "preparing"
                    ? "Preparing upload..."
                    : "Uploading to storage..."}
                </span>
                {uploadStage === "uploading" && <span>{progress}%</span>}
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={cn(
                    "h-full rounded-full bg-gradient-to-r from-accent to-accent-secondary transition-all duration-300",
                    uploadStage === "preparing" && "animate-pulse",
                  )}
                  style={{
                    width: uploadStage === "preparing" ? "100%" : `${progress}%`,
                  }}
                />
              </div>
            </div>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
