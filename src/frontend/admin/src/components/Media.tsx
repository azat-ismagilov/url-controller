import { ChangeEvent, DragEvent, useCallback, useEffect, useState } from "react";
import {
    Box, Button, Container, Dialog, DialogActions, DialogContent, DialogContentText,
    DialogTitle, Divider, LinearProgress, Link, Paper, Stack, Typography,
} from "@mui/material";
import axios from "axios";

import { BASE_URL_BACKEND } from "../config";
import logger from "../logger";

type MediaFile = {
    name: string;
    size: number;
    url: string;
    version: string;
};

type Upload = {
    file: File;
    status: "ready" | "uploading" | "uploaded" | "skipped" | "error";
    progress?: number;
    message?: string;
};

type Confirmation = {
    title: string;
    message: string;
    action: string;
    destructive?: boolean;
};

const mediaApi = BASE_URL_BACKEND + "/api/admin/media";
const maxUploadBytes = 512 * 1024 * 1024;
const supportedFiles = /\.(mp4|webm|png|jpe?g|gif|webp)$/i;

function formatSize(bytes: number) {
    if (bytes < 1024) return `${bytes} B`;
    const inMegabytes = bytes >= 1024 ** 2;
    const value = bytes / (inMegabytes ? 1024 ** 2 : 1024);
    return `${value.toLocaleString("en-US", { maximumFractionDigits: 1 })} ${inMegabytes ? "MB" : "KB"}`;
}

function requestError(error: unknown, fallback: string) {
    return axios.isAxiosError<{ error?: string }>(error) ? error.response?.data?.error ?? fallback : fallback;
}

function createUpload(file: File): Upload {
    if (!supportedFiles.test(file.name)) return { file, status: "error", message: "Unsupported file type" };
    if (file.size > maxUploadBytes) return { file, status: "error", message: "File exceeds 512 MB" };
    if (!file.size) return { file, status: "error", message: "File is empty" };
    return { file, status: "ready" };
}

function fileUrl(file: MediaFile) {
    return new URL(file.url, BASE_URL_BACKEND).href;
}

export default function Media() {
    const [files, setFiles] = useState<MediaFile[]>([]);
    const [uploads, setUploads] = useState<Upload[]>([]);
    const [loading, setLoading] = useState(true);
    const [listError, setListError] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [dragging, setDragging] = useState(false);
    const [copied, setCopied] = useState<string>();
    const [confirmation, setConfirmation] = useState<(Confirmation & { resolve: (accepted: boolean) => void }) | null>(null);

    const refresh = useCallback(async () => {
        setLoading(true);
        setListError(false);
        try {
            const { data } = await axios.get<{ files: MediaFile[] }>(mediaApi);
            setFiles(data.files);
        } catch (error) {
            logger.error(error, "Could not load media files");
            setListError(true);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => { void refresh(); }, [refresh]);

    function confirm(details: Confirmation) {
        return new Promise<boolean>(resolve => setConfirmation({ ...details, resolve }));
    }

    function answer(accepted: boolean) {
        confirmation?.resolve(accepted);
        setConfirmation(null);
    }

    function addFiles(incoming: FileList | null) {
        if (uploading || !incoming?.length) return;
        setUploads(current => {
            const next = current.filter(item => item.status === "ready" || item.status === "error");
            for (const file of Array.from(incoming)) {
                if (!next.some(item => item.status === "ready" && item.file.name === file.name)) next.push(createUpload(file));
            }
            return next;
        });
    }

    function selectFiles(event: ChangeEvent<HTMLInputElement>) {
        addFiles(event.target.files);
        event.target.value = "";
    }

    function dropFiles(event: DragEvent<HTMLDivElement>) {
        event.preventDefault();
        setDragging(false);
        addFiles(event.dataTransfer.files);
    }

    function updateUpload(file: File, update: Partial<Upload>) {
        setUploads(current => current.map(item => item.file === file ? { ...item, ...update } : item));
    }

    function sendFile(file: File, replace: boolean) {
        updateUpload(file, { status: "uploading", progress: 0 });
        return axios.post<MediaFile>(mediaApi, file, {
            params: { name: file.name, ...(replace ? { replace: "1" } : {}) },
            headers: { "Content-Type": "application/octet-stream" },
            onUploadProgress: ({ loaded }) => updateUpload(file, { progress: Math.min(100, Math.round(loaded / file.size * 100)) }),
        });
    }

    function confirmReplacement(name: string) {
        return confirm({ title: "Replace file?", message: `“${name}” already exists. Replace it?`, action: "Replace" });
    }

    async function uploadFiles() {
        if (uploading || deleting || confirmation) return;
        setUploading(true);
        const names = new Set(files.map(file => file.name));
        try {
            for (const { file } of uploads.filter(item => item.status === "ready")) {
                const replace = names.has(file.name);
                if (replace && !await confirmReplacement(file.name)) {
                    updateUpload(file, { status: "skipped", message: "Skipped" });
                    continue;
                }
                try {
                    try {
                        await sendFile(file, replace);
                    } catch (error) {
                        if (!axios.isAxiosError(error) || error.response?.status !== 409 || replace) throw error;
                        if (!await confirmReplacement(file.name)) {
                            updateUpload(file, { status: "skipped", message: "Skipped" });
                            continue;
                        }
                        await sendFile(file, true);
                    }
                    names.add(file.name);
                    updateUpload(file, { status: "uploaded", message: "Uploaded" });
                } catch (error) {
                    updateUpload(file, { status: "error", message: requestError(error, "Could not upload the file.") });
                }
            }
            await refresh();
        } finally {
            setUploading(false);
        }
    }

    async function deleteFile(file: MediaFile) {
        if (uploading || deleting || confirmation) return;
        if (!await confirm({
            title: "Delete file?",
            message: `Delete “${file.name}”? Its public link will stop working.`,
            action: "Delete",
            destructive: true,
        })) return;
        setDeleting(true);
        try {
            await axios.delete(mediaApi, { params: { name: file.name }, headers: { "If-Match": file.version } });
            setFiles(previous => previous.filter(entry => entry.name !== file.name));
            logger.success(file.name, "File deleted");
        } catch (error) {
            logger.error(error, requestError(error, "Could not delete the file."));
            await refresh();
        } finally {
            setDeleting(false);
        }
    }

    async function copyLink(file: MediaFile) {
        try {
            await navigator.clipboard.writeText(fileUrl(file));
            setCopied(file.name);
        } catch (error) {
            logger.error(error, "Use the link menu to copy its address");
        }
    }

    return (
        <Container maxWidth="md" sx={{ py: { xs: 2, sm: 4 } }}>
            <Stack spacing={2}>
                <Link href="/admin" alignSelf="flex-start">← Control panel</Link>
                <Typography component="h1" variant="h4">Media</Typography>
                <Paper variant="outlined" sx={{ p: { xs: 2, sm: 3 } }}>
                    <Stack spacing={2}>
                        <Typography component="h2" variant="h6">Upload files</Typography>
                        <Box
                            onDragOver={event => { event.preventDefault(); if (!uploading) setDragging(true); }}
                            onDragLeave={event => {
                                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
                            }}
                            onDrop={dropFiles}
                            sx={{ border: "1px dashed", borderColor: dragging ? "primary.main" : "divider", borderRadius: 1,
                                bgcolor: dragging ? "action.hover" : "background.default", p: 3, textAlign: "center" }}
                        >
                            <Button component="label" variant="outlined" disabled={uploading}>
                                Choose files
                                <input hidden type="file" accept=".mp4,.webm,.png,.jpg,.jpeg,.gif,.webp" multiple onChange={selectFiles} />
                            </Button>
                            <Typography sx={{ mt: 1 }}>Or drag and drop them here</Typography>
                            <Typography variant="body2" color="text.secondary">MP4, WebM, PNG, JPEG, GIF, WebP · up to 512 MB per file</Typography>
                        </Box>
                        {uploads.map(({ file, status, progress, message }, index) => (
                            <Box key={`${file.name}-${index}`}>
                                <Stack direction="row" spacing={1} justifyContent="space-between" alignItems="center">
                                    <Box sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
                                        <Typography>{file.name}</Typography>
                                        <Typography variant="body2" color={status === "error" ? "error" : "text.secondary"}>
                                            {status === "uploading" ? (progress === 100 ? "Saving…" : `Uploading · ${progress ?? 0}%`) : message ?? formatSize(file.size)}
                                        </Typography>
                                    </Box>
                                    <Button size="small" disabled={uploading} onClick={() => setUploads(previous => previous.filter((_, i) => i !== index))}>
                                        Remove
                                    </Button>
                                </Stack>
                                {status === "uploading" && <LinearProgress variant="determinate" value={progress ?? 0} aria-label={`Upload progress for ${file.name}`} />}
                            </Box>
                        ))}
                        <Button variant="contained" sx={{ alignSelf: "flex-start" }} onClick={uploadFiles}
                            disabled={uploading || deleting || !uploads.some(item => item.status === "ready")}>
                            Upload
                        </Button>
                    </Stack>
                </Paper>
                <Paper variant="outlined" sx={{ p: { xs: 2, sm: 3 } }}>
                    <Stack spacing={1.5}>
                        <Stack direction="row" justifyContent="space-between" alignItems="center">
                            <Typography component="h2" variant="h6">Files on the server</Typography>
                            <Button size="small" onClick={refresh} disabled={loading}>Refresh</Button>
                        </Stack>
                        <Typography variant="body2" color="text.secondary">Anyone with a file link can open it.</Typography>
                        {loading && <LinearProgress aria-label="Loading files" />}
                        {listError && <Typography color="error">Could not load the file list. Try again.</Typography>}
                        {!loading && !listError && !files.length && <Typography color="text.secondary">No files yet.</Typography>}
                        <Stack divider={<Divider />} spacing={1} component="ul" sx={{ listStyle: "none", p: 0, m: 0 }}>
                            {files.map(file => (
                                <Stack component="li" key={file.name} direction={{ xs: "column", sm: "row" }} spacing={1}
                                    alignItems={{ xs: "flex-start", sm: "center" }} justifyContent="space-between">
                                    <Box sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
                                        <Link href={fileUrl(file)} target="_blank" rel="noopener">{file.name}</Link>
                                        <Typography variant="body2" color="text.secondary">{formatSize(file.size)}</Typography>
                                    </Box>
                                    <Stack direction="row" spacing={1} sx={{ flexShrink: 0 }}>
                                        <Button size="small" onClick={() => void copyLink(file)}>{copied === file.name ? "Copied" : "Copy link"}</Button>
                                        <Button size="small" color="error" aria-label={`Delete ${file.name}`} disabled={uploading || deleting}
                                            onClick={() => void deleteFile(file)}>Delete</Button>
                                    </Stack>
                                </Stack>
                            ))}
                        </Stack>
                    </Stack>
                </Paper>
            </Stack>
            <Dialog open={!!confirmation} onClose={() => answer(false)} aria-labelledby="media-confirm-title">
                <DialogTitle id="media-confirm-title">{confirmation?.title}</DialogTitle>
                <DialogContent><DialogContentText>{confirmation?.message}</DialogContentText></DialogContent>
                <DialogActions>
                    <Button onClick={() => answer(false)} autoFocus>Cancel</Button>
                    <Button onClick={() => answer(true)} variant="contained" color={confirmation?.destructive ? "error" : "primary"}>
                        {confirmation?.action}
                    </Button>
                </DialogActions>
            </Dialog>
        </Container>
    );
}
