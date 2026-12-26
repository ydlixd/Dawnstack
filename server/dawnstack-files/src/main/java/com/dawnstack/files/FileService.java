package com.dawnstack.files;

import com.dawnstack.common.exception.ApiException;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

import java.security.SecureRandom;
import java.time.Instant;
import java.util.Base64;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 文件存储：支持本地磁盘（默认）与 MinIO / S3 兼容对象存储（dawnstack.storage.type=minio）。
 * 流程：presign 获取上传地址 → PUT 上传内容 → GET 下载；MinIO 模式返回直传预签名 PUT URL，下载由服务端代理读取。
 */
@Service
public class FileService {

    public record PresignResult(String fileId, String uploadUrl, String downloadUrl, String method, long expiresAt) {
    }

    public record FileMeta(String token, Long userId, String filename, String contentType, long size, long expiresAt) {
    }

    private final Map<String, FileMeta> metas = new ConcurrentHashMap<>();
    private final SecureRandom random = new SecureRandom();
    private final String baseDir;
    private final MinioPresigner presigner;
    private final HttpClient httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();

    public FileService(
            @Value("${dawnstack.storage.local-dir:./data/uploads}") String localDir,
            @Value("${dawnstack.storage.type:local}") String storageType,
            @Value("${dawnstack.storage.minio.endpoint:}") String minioEndpoint,
            @Value("${dawnstack.storage.minio.access-key:}") String minioAccessKey,
            @Value("${dawnstack.storage.minio.secret-key:}") String minioSecretKey,
            @Value("${dawnstack.storage.minio.bucket:dawnstack}") String minioBucket,
            @Value("${dawnstack.storage.minio.region:us-east-1}") String minioRegion) {
        java.io.File d = new java.io.File(localDir);
        if (!d.exists()) d.mkdirs();
        this.baseDir = localDir;
        boolean useMinio = "minio".equalsIgnoreCase(storageType) || "s3".equalsIgnoreCase(storageType);
        if (useMinio) {
            if (minioEndpoint == null || minioEndpoint.isBlank() || minioAccessKey == null || minioAccessKey.isBlank() || minioSecretKey == null || minioSecretKey.isBlank()) {
                throw new IllegalStateException("dawnstack.storage.type=minio 需要配置 endpoint / access-key / secret-key");
            }
            this.presigner = new MinioPresigner(new MinioPresigner.Config(minioEndpoint, minioAccessKey, minioSecretKey, minioBucket, minioRegion));
        } else {
            this.presigner = null;
        }
    }

    public boolean isMinio() {
        return presigner != null;
    }

    public PresignResult presign(Long userId, String filename, String contentType, long size) {
        if (filename == null || filename.isBlank()) throw ApiException.badRequest("filename 不能为空");
        if (size > 50L * 1024 * 1024) throw ApiException.badRequest("文件大小超过 50MB 限制");
        byte[] bytes = new byte[24];
        random.nextBytes(bytes);
        String token = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes).replace("-", "").replace("_", "");
        long expiresAt = Instant.now().plusSeconds(900).toEpochMilli();
        // add by ydlixd 2026-12-23: 安全修复 H5，contentType 只接受合法 MIME 类型（防响应头注入/解析异常）
        String ct = sanitizeContentType(contentType);
        metas.put(token, new FileMeta(token, userId, sanitize(filename), ct, size, expiresAt));
        if (presigner != null) {
            String uploadUrl = presigner.presign("PUT", token, 900);
            return new PresignResult(token, uploadUrl, "/api/v1/files/" + token, "PUT", expiresAt);
        }
        return new PresignResult(token, "/api/v1/files/" + token, "/api/v1/files/" + token, "PUT", expiresAt);
    }

    public FileMeta upload(String token, Long userId, byte[] data) {
        FileMeta meta = metas.get(token);
        if (meta == null) throw ApiException.notFound("上传地址无效或已过期");
        if (!meta.userId().equals(userId)) throw ApiException.forbidden("无权上传该文件");
        if (System.currentTimeMillis() > meta.expiresAt()) throw ApiException.badRequest("上传地址已过期");
        if (data == null) data = new byte[0];
        if (data.length > 50L * 1024 * 1024) throw ApiException.badRequest("文件大小超过 50MB 限制");
        try {
            if (presigner != null) {
                String putUrl = presigner.presign("PUT", token, 900);
                HttpRequest req = HttpRequest.newBuilder(URI.create(putUrl))
                        .timeout(Duration.ofSeconds(60))
                        .header("Content-Type", meta.contentType())
                        .PUT(HttpRequest.BodyPublishers.ofByteArray(data))
                        .build();
                HttpResponse<Void> res = httpClient.send(req, HttpResponse.BodyHandlers.discarding());
                if (res.statusCode() / 100 != 2) throw ApiException.badRequest("对象存储上传失败（HTTP " + res.statusCode() + "）");
            } else {
                java.nio.file.Files.write(java.nio.file.Path.of(baseDir, token + ".bin"), data);
            }
        } catch (ApiException e) {
            throw e;
        } catch (Exception e) {
            throw ApiException.badRequest("文件写入失败");
        }
        FileMeta stored = new FileMeta(meta.token(), meta.userId(), meta.filename(), meta.contentType(), data.length, Long.MAX_VALUE);
        metas.put(token, stored);
        return stored;
    }

    public byte[] read(String token) {
        FileMeta meta = metas.get(token);
        if (meta == null) throw ApiException.notFound("文件不存在");
        try {
            if (presigner != null) {
                String getUrl = presigner.presign("GET", token, 900);
                HttpRequest req = HttpRequest.newBuilder(URI.create(getUrl)).timeout(Duration.ofSeconds(30)).GET().build();
                HttpResponse<byte[]> res = httpClient.send(req, HttpResponse.BodyHandlers.ofByteArray());
                if (res.statusCode() / 100 != 2) throw ApiException.notFound("文件不存在");
                return res.body();
            }
            if (meta.expiresAt() != Long.MAX_VALUE || !java.nio.file.Files.exists(java.nio.file.Path.of(baseDir, token + ".bin"))) {
                throw ApiException.notFound("文件不存在");
            }
            return java.nio.file.Files.readAllBytes(java.nio.file.Path.of(baseDir, token + ".bin"));
        } catch (ApiException e) {
            throw e;
        } catch (Exception e) {
            throw ApiException.notFound("文件不存在");
        }
    }

    public FileMeta meta(String token) {
        FileMeta meta = metas.get(token);
        if (meta == null) throw ApiException.notFound("文件不存在");
        return meta;
    }

    /** 仅保留合法的 type/subtype 形式媒体类型，其余一律回落为 octet-stream。 */
    public static String sanitizeContentType(String contentType) {
        if (contentType == null) return "application/octet-stream";
        String ct = contentType.trim();
        if (ct.length() > 100 || !ct.matches("^[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+$")) return "application/octet-stream";
        return ct.toLowerCase(java.util.Locale.ROOT);
    }

    private static String sanitize(String name) {
        String n = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        if (n.isEmpty()) n = "file";
        return n.length() > 120 ? n.substring(0, 120) : n;
    }
}
