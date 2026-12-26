package com.dawnstack.files;

import com.dawnstack.common.exception.ApiException;
import com.dawnstack.common.model.Result;
import com.dawnstack.common.security.CurrentUser;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

@RestController
@RequestMapping("/api/v1/files")
public class FileController {

    private static final int MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

    public record PresignRequest(@NotBlank String filename, String contentType, long size) {
    }

    private final FileService fileService;

    public FileController(FileService fileService) {
        this.fileService = fileService;
    }

    @PostMapping("/presign")
    public Result<FileService.PresignResult> presign(@Valid @RequestBody PresignRequest req) {
        return Result.ok(fileService.presign(CurrentUser.id(), req.filename(), req.contentType(), req.size()));
    }

    /**
     * add by ydlixd 2026-12-23: 安全修复 H5/M4。
     * 旧实现 `@RequestBody byte[]` 会先把无限长度的请求体整体读入内存（multipart 限制不生效）。
     * 现改为流式读取并硬限制 50MB，超过即拒绝。
     */
    @PutMapping("/{token}")
    public Result<FileService.FileMeta> upload(@PathVariable String token, HttpServletRequest request) {
        long declared = request.getContentLengthLong();
        if (declared > MAX_UPLOAD_BYTES) throw ApiException.badRequest("文件大小超过 50MB 限制");
        byte[] data;
        try {
            data = readLimited(request.getInputStream(), MAX_UPLOAD_BYTES);
        } catch (ApiException e) {
            throw e;
        } catch (IOException e) {
            throw ApiException.badRequest("文件读取失败");
        }
        return Result.ok(fileService.upload(token, CurrentUser.id(), data));
    }

    /**
     * add by ydlixd 2026-12-23: 安全修复 H5。
     * 旧实现未校验文件归属，任何登录用户拿到/猜到 token 即可下载他人文件（IDOR）；
     * 且 contentType 直接反射到响应头、filename 未转义拼进 Content-Disposition。
     */
    @GetMapping("/{token}")
    public ResponseEntity<byte[]> download(@PathVariable String token) {
        FileService.FileMeta meta = fileService.meta(token);
        if (!meta.userId().equals(CurrentUser.id())) throw ApiException.forbidden("无权下载该文件");
        byte[] bytes = fileService.read(token);
        MediaType mediaType;
        try {
            mediaType = MediaType.parseMediaType(FileService.sanitizeContentType(meta.contentType()));
        } catch (Exception e) {
            mediaType = MediaType.APPLICATION_OCTET_STREAM;
        }
        String disposition = ContentDisposition.attachment().filename(meta.filename(), StandardCharsets.UTF_8).build().toString();
        return ResponseEntity.ok()
                .contentType(mediaType)
                .header(HttpHeaders.CONTENT_DISPOSITION, disposition)
                .header("X-Content-Type-Options", "nosniff")
                .contentLength(bytes.length)
                .body(bytes);
    }

    private static byte[] readLimited(InputStream in, int max) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int total = 0;
        int n;
        while ((n = in.read(buf)) != -1) {
            total += n;
            if (total > max) throw ApiException.badRequest("文件大小超过 50MB 限制");
            out.write(buf, 0, n);
        }
        return out.toByteArray();
    }
}
