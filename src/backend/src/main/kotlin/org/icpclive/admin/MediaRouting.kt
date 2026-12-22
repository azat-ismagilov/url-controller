package org.icpclive.admin

import io.ktor.http.*
import io.ktor.server.application.*
import io.ktor.server.request.*
import io.ktor.server.response.*
import io.ktor.server.routing.*
import io.ktor.utils.io.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import java.io.EOFException
import java.io.IOException
import java.net.URI
import java.net.URLEncoder
import java.nio.charset.StandardCharsets.UTF_8
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.attribute.BasicFileAttributes
import java.util.Locale

internal const val mediaStagingDirectoryName = ".media-staging"
private const val maxUploadBytes = 512L * 1024 * 1024
private const val diskReserveBytes = 256L * 1024 * 1024
private val supportedExtensions = setOf("mp4", "webm", "png", "jpg", "jpeg", "gif", "webp")

@Serializable
private data class MediaEntry(val name: String, val size: Long, val url: String, val version: String)

@Serializable
private data class MediaList(val files: List<MediaEntry>)

@Serializable
private data class MediaError(val error: String)

private class MediaRequestException(val status: HttpStatusCode, message: String) : RuntimeException(message)

private fun reject(status: HttpStatusCode, message: String): Nothing = throw MediaRequestException(status, message)

internal fun Route.configureMediaRouting(directory: Path, allowedOrigin: String?) {
    val media = MediaLibrary(directory.toAbsolutePath().normalize())

    get {
        call.handleMediaRequest {
            call.respond(MediaList(media.list()))
        }
    }
    post {
        call.handleMediaRequest {
            call.requireMediaOrigin(allowedOrigin)
            val name = call.mediaFileName()
            val options = call.request.queryParameters.getAll("replace") ?: listOf("0")
            val replace = when (options) {
                listOf("0") -> false
                listOf("1") -> true
                else -> reject(HttpStatusCode.BadRequest, "Invalid replacement option.")
            }
            val extension = name.substringAfterLast('.', "").lowercase(Locale.ROOT)
            if (extension !in supportedExtensions) {
                reject(HttpStatusCode.UnsupportedMediaType, "Supported formats are MP4, WebM, PNG, JPEG, GIF, and WebP.")
            }
            if (call.request.contentType().withoutParameters() != ContentType.Application.OctetStream) {
                reject(HttpStatusCode.UnsupportedMediaType, "The upload must contain a binary file.")
            }
            val size = call.request.header(HttpHeaders.ContentLength)?.toLongOrNull()
                ?: reject(HttpStatusCode.LengthRequired, "The upload must include the file size.")
            if (size <= 0) reject(HttpStatusCode.BadRequest, "The file is empty.")
            if (size > maxUploadBytes) reject(HttpStatusCode.PayloadTooLarge, "The file exceeds 512 MB.")

            val entry = media.upload(name, extension, size, replace, call.receiveChannel())
            call.respond(HttpStatusCode.Created, entry)
        }
    }
    delete {
        call.handleMediaRequest {
            call.requireMediaOrigin(allowedOrigin)
            val name = call.mediaFileName()
            val version = call.request.header(HttpHeaders.IfMatch)
                ?: reject(HttpStatusCode(428, "Precondition Required"), "Refresh the file list before deleting this file.")
            media.delete(name, version)
            call.respond(HttpStatusCode.NoContent)
        }
    }
}

private suspend fun ApplicationCall.handleMediaRequest(block: suspend () -> Unit) {
    response.header(HttpHeaders.CacheControl, "no-store")
    try {
        block()
    } catch (error: MediaRequestException) {
        respond(error.status, MediaError(error.message.orEmpty()))
    } catch (error: IOException) {
        application.log.error("Media operation failed", error)
        respond(HttpStatusCode.InternalServerError, MediaError("Could not complete the media operation."))
    }
}

private fun ApplicationCall.mediaFileName(): String {
    val name = request.queryParameters.getAll("name")?.singleOrNull()
        ?: reject(HttpStatusCode.BadRequest, "Enter a file name.")
    if (name.isBlank() || name != name.trim() || name.startsWith('.') || name.endsWith('.') ||
        name.toByteArray(UTF_8).size > 240 || name.any {
            it in "/\\:*?\"<>|" || it.isISOControl() || Character.getType(it) == Character.FORMAT.toInt()
        }
    ) {
        reject(HttpStatusCode.BadRequest, "Choose a different file name.")
    }
    return name
}

private fun ApplicationCall.requireMediaOrigin(allowedOrigin: String?) {
    val peer = request.local.remoteHost
    val forwardedScheme = request.header("X-Forwarded-Proto")?.takeIf {
        peer in setOf("127.0.0.1", "::1", "0:0:0:0:0:0:0:1") && it in setOf("http", "https")
    }
    val host = request.header(HttpHeaders.Host)
    val expected = originOf(allowedOrigin ?: "${forwardedScheme ?: request.local.scheme}://$host")
    val origin = originOf(request.header(HttpHeaders.Origin))
    if (origin == null || origin != expected) {
        reject(HttpStatusCode.Forbidden, "Open the Media page on the URL Controller domain.")
    }
}

private fun originOf(value: String?): Triple<String, String, Int>? {
    if (value == null) return null
    val uri = runCatching { URI(value) }.getOrNull() ?: return null
    val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
    val host = uri.host?.lowercase(Locale.ROOT) ?: return null
    if (scheme !in setOf("http", "https") || uri.userInfo != null ||
        uri.rawPath !in listOf(null, "", "/") || uri.rawQuery != null || uri.rawFragment != null
    ) return null
    return Triple(scheme, host, if (uri.port != -1) uri.port else if (scheme == "https") 443 else 80)
}

internal fun publicMediaUrl(relativePath: Path): String =
    "/media/" + relativePath.joinToString("/") { URLEncoder.encode(it.toString(), UTF_8).replace("+", "%20") }

private class MediaLibrary(private val directory: Path) {
    private val staging = directory.resolve(mediaStagingDirectoryName)
    private val uploads = Semaphore(3)
    private val changes = Mutex()

    suspend fun list(): List<MediaEntry> = withContext(Dispatchers.IO) {
        if (!Files.isDirectory(directory)) return@withContext emptyList()
        Files.newDirectoryStream(directory).use { entries ->
            entries.mapNotNull { path ->
                val name = path.fileName.toString()
                if (name.startsWith('.')) return@mapNotNull null
                val info = attributes(path)?.takeIf { it.isRegularFile } ?: return@mapNotNull null
                entry(path.fileName, info)
            }.sortedBy { it.name.lowercase(Locale.ROOT) }
        }
    }

    suspend fun upload(name: String, extension: String, size: Long, replace: Boolean, source: ByteReadChannel): MediaEntry {
        if (!uploads.tryAcquire()) {
            reject(HttpStatusCode.ServiceUnavailable, "The server is busy with other uploads. Try again shortly.")
        }
        try {
            return withContext(Dispatchers.IO) {
                Files.createDirectories(directory)
                Files.createDirectories(staging)
                val target = directory.resolve(name)
                checkDestination(target, replace)
                if (Files.getFileStore(staging).usableSpace < size + diskReserveBytes) {
                    reject(HttpStatusCode.InsufficientStorage, "The server does not have enough space.")
                }

                val temporary = Files.createTempFile(staging, "upload-", ".tmp")
                try {
                    receiveFile(source, temporary, size, extension)
                    changes.withLock {
                        checkDestination(target, replace)
                        if (replace) {
                            Files.move(temporary, target, ATOMIC_MOVE, REPLACE_EXISTING)
                        } else {
                            try {
                                Files.createLink(target, temporary)
                            } catch (_: FileAlreadyExistsException) {
                                reject(HttpStatusCode.Conflict, "A file with that name already exists.")
                            }
                        }
                        entry(target.fileName, Files.readAttributes(target, BasicFileAttributes::class.java, NOFOLLOW_LINKS))
                    }
                } finally {
                    Files.deleteIfExists(temporary)
                }
            }
        } finally {
            uploads.release()
        }
    }

    suspend fun delete(name: String, expectedVersion: String): Unit = withContext(Dispatchers.IO) {
        changes.withLock {
            val target = directory.resolve(name)
            val info = attributes(target)?.takeIf { it.isRegularFile }
                ?: reject(HttpStatusCode.NotFound, "File not found.")
            if (expectedVersion != version(info)) {
                reject(HttpStatusCode.PreconditionFailed, "The file has changed. Check it before deleting it.")
            }
            if (!Files.deleteIfExists(target)) reject(HttpStatusCode.NotFound, "The file has already been deleted.")
        }
    }

    private fun checkDestination(target: Path, replace: Boolean) {
        val info = attributes(target) ?: return
        if (!info.isRegularFile) reject(HttpStatusCode.BadRequest, "That path is already in use. Choose a different file name.")
        if (!replace) reject(HttpStatusCode.Conflict, "A file with that name already exists.")
    }

    private fun attributes(path: Path): BasicFileAttributes? = try {
        Files.readAttributes(path, BasicFileAttributes::class.java, NOFOLLOW_LINKS)
    } catch (_: NoSuchFileException) {
        null
    }

    private fun entry(fileName: Path, info: BasicFileAttributes) = MediaEntry(
        fileName.toString(), info.size(), publicMediaUrl(fileName), version(info)
    )

    private fun version(info: BasicFileAttributes): String {
        val key = "${info.fileKey()}:${info.lastModifiedTime()}:${info.creationTime()}:${info.size()}"
        val digest = java.security.MessageDigest.getInstance("SHA-256").digest(key.toByteArray(UTF_8))
        return digest.take(12).joinToString("", prefix = "\"", postfix = "\"") { "%02x".format(it.toInt() and 0xff) }
    }
}

private suspend fun receiveFile(source: ByteReadChannel, target: Path, size: Long, extension: String) {
    val header = ByteArray(minOf(size, 16L).toInt())
    try {
        source.readFully(header, 0, header.size)
    } catch (_: EOFException) {
        reject(HttpStatusCode.BadRequest, "The upload was interrupted. Try again.")
    }
    if (!matchesType(header, extension)) {
        reject(HttpStatusCode.UnsupportedMediaType, "The file contents do not match its extension.")
    }

    Files.newOutputStream(target).use { output ->
        output.write(header)
        var remaining = size - header.size
        val buffer = ByteArray(128 * 1024)
        while (remaining > 0) {
            val count = source.readAvailable(buffer, 0, minOf(remaining, buffer.size.toLong()).toInt())
            if (count < 0) reject(HttpStatusCode.BadRequest, "The upload was interrupted. Try again.")
            output.write(buffer, 0, count)
            remaining -= count
        }
    }
}

private fun matchesType(header: ByteArray, extension: String): Boolean {
    fun at(signature: ByteArray, offset: Int = 0): Boolean =
        header.size >= offset + signature.size && signature.indices.all { header[offset + it] == signature[it] }

    return when (extension) {
        "mp4" -> at("ftyp".toByteArray(), 4)
        "webm" -> at(byteArrayOf(0x1a, 0x45, 0xdf.toByte(), 0xa3.toByte()))
        "png" -> at(byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))
        "jpeg", "jpg" -> at(byteArrayOf(0xff.toByte(), 0xd8.toByte(), 0xff.toByte()))
        "gif" -> at("GIF87a".toByteArray()) || at("GIF89a".toByteArray())
        "webp" -> at("RIFF".toByteArray()) && at("WEBP".toByteArray(), 8)
        else -> false
    }
}
