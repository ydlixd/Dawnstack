package com.dawnstack.auth.service;

import com.dawnstack.auth.entity.User;
import com.dawnstack.common.security.AuthUser;
import io.jsonwebtoken.Claims;
import io.jsonwebtoken.Jwts;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.NoSuchAlgorithmException;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.interfaces.RSAKey;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.X509EncodedKeySpec;
import java.time.Instant;
import java.util.Base64;
import java.util.Date;

/**
 * RS256 JWT 服务。
 * - 生产多实例部署：通过 dawnstack.jwt.private-key(-path) / public-key(-path) 配置固定 RSA 密钥；
 * - 未配置时（开发/单实例）：在 dawnstack.jwt.key-directory 下生成并持久化密钥对，重启后复用。
 */
@Service
public class JwtService {

    private static final Logger log = LoggerFactory.getLogger(JwtService.class);
    private static final String PRIVATE_KEY_FILE = "jwt-private.pem";
    private static final String PUBLIC_KEY_FILE = "jwt-public.pem";

    private final PrivateKey privateKey;
    private final PublicKey publicKey;
    private final JwtProperties properties;

    public JwtService(JwtProperties properties) {
        this.properties = properties;
        String priv = loadPem(properties.getPrivateKey(), properties.getPrivateKeyPath());
        String pub = loadPem(properties.getPublicKey(), properties.getPublicKeyPath());
        if (priv != null || pub != null) {
            if (priv == null || pub == null) {
                throw new IllegalStateException("JWT RSA 密钥配置不完整：private-key 与 public-key 必须同时配置");
            }
            try {
                this.privateKey = parsePrivateKey(priv);
                this.publicKey = parsePublicKey(pub);
                validateKeyPair(this.privateKey, this.publicKey);
                log.info("JWT 使用配置的固定 RSA 密钥");
            } catch (IllegalStateException e) {
                throw e;
            } catch (Exception e) {
                throw new IllegalStateException("JWT RSA 密钥加载失败：" + e.getMessage(), e);
            }
        } else {
            KeyPair kp = loadOrCreatePersistentKeyPair();
            this.privateKey = kp.getPrivate();
            this.publicKey = kp.getPublic();
        }
    }

    private KeyPair loadOrCreatePersistentKeyPair() {
        String configuredDirectory = properties.getKeyDirectory();
        Path directory = Path.of(configuredDirectory == null || configuredDirectory.isBlank()
                ? "./data/jwt" : configuredDirectory).toAbsolutePath().normalize();
        Path privatePath = directory.resolve(PRIVATE_KEY_FILE);
        Path publicPath = directory.resolve(PUBLIC_KEY_FILE);

        try {
            if (Files.isRegularFile(privatePath) || Files.isRegularFile(publicPath)) {
                return loadPersistentKeyPair(privatePath, publicPath);
            }

            Files.createDirectories(directory);
            restrictPermissions(directory, "rwx------", true);
            Path lockPath = directory.resolve(".jwt-keys.lock");
            try (FileChannel channel = FileChannel.open(lockPath,
                    StandardOpenOption.CREATE, StandardOpenOption.WRITE);
                 FileLock ignored = channel.lock()) {
                // Another process may have created the pair while this instance waited.
                if (Files.isRegularFile(privatePath) || Files.isRegularFile(publicPath)) {
                    return loadPersistentKeyPair(privatePath, publicPath);
                }

                KeyPair keyPair = generateRsaKeyPair();
                writePemAtomically(privatePath, toPem("PRIVATE KEY", keyPair.getPrivate().getEncoded()), true);
                writePemAtomically(publicPath, toPem("PUBLIC KEY", keyPair.getPublic().getEncoded()), false);
                log.warn("未配置固定 JWT RSA 密钥，已在本地目录生成持久密钥（{}）；重启将复用。"
                        + "多实例部署必须配置共享的固定密钥", directory);
                return keyPair;
            }
        } catch (IllegalStateException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalStateException("JWT 本地持久密钥加载或生成失败：" + directory, e);
        }
    }

    private KeyPair loadPersistentKeyPair(Path privatePath, Path publicPath) throws Exception {
        if (!Files.isRegularFile(privatePath) || !Files.isRegularFile(publicPath)) {
            throw new IllegalStateException("本地 JWT 密钥文件不完整，必须同时存在 "
                    + PRIVATE_KEY_FILE + " 与 " + PUBLIC_KEY_FILE + "：" + privatePath.getParent());
        }
        PrivateKey privateKey = parsePrivateKey(Files.readString(privatePath, StandardCharsets.UTF_8));
        PublicKey publicKey = parsePublicKey(Files.readString(publicPath, StandardCharsets.UTF_8));
        validateKeyPair(privateKey, publicKey);
        log.info("JWT 使用本地持久 RSA 密钥：{}", privatePath.getParent());
        return new KeyPair(publicKey, privateKey);
    }

    private static void validateKeyPair(PrivateKey privateKey, PublicKey publicKey) {
        int privateBits = ((RSAKey) privateKey).getModulus().bitLength();
        int publicBits = ((RSAKey) publicKey).getModulus().bitLength();
        if (privateBits < 2048 || publicBits < 2048) {
            throw new IllegalStateException("JWT RSA 密钥长度不足 2048 位");
        }
        if (!((RSAKey) privateKey).getModulus().equals(((RSAKey) publicKey).getModulus())) {
            throw new IllegalStateException("JWT RSA 公私钥不匹配");
        }
    }

    private static String toPem(String type, byte[] encoded) {
        String base64 = Base64.getMimeEncoder(64, "\n".getBytes(StandardCharsets.US_ASCII)).encodeToString(encoded);
        return "-----BEGIN " + type + "-----\n" + base64 + "\n-----END " + type + "-----\n";
    }

    private static void writePemAtomically(Path target, String pem, boolean privateKey) throws IOException {
        Path temporary = Files.createTempFile(target.getParent(), ".dawnstack-jwt-", ".tmp");
        try {
            Files.writeString(temporary, pem, StandardCharsets.UTF_8,
                    StandardOpenOption.TRUNCATE_EXISTING);
            restrictPermissions(temporary, privateKey ? "rw-------" : "rw-r--r--", true);
            try {
                Files.move(temporary, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(temporary, target, StandardCopyOption.REPLACE_EXISTING);
            }
        } finally {
            Files.deleteIfExists(temporary);
        }
    }

    private static void restrictPermissions(Path path, String permissions, boolean bestEffort) throws IOException {
        try {
            Files.setPosixFilePermissions(path, PosixFilePermissions.fromString(permissions));
        } catch (UnsupportedOperationException e) {
            if (!bestEffort) throw e;
        }
    }

    private static String loadPem(String inline, String path) {
        if (inline != null && !inline.isBlank()) return inline;
        if (path != null && !path.isBlank()) {
            try {
                return Files.readString(Path.of(path));
            } catch (Exception e) {
                throw new IllegalStateException("无法读取 JWT 密钥文件：" + path, e);
            }
        }
        return null;
    }

    static PrivateKey parsePrivateKey(String pem) throws Exception {
        String base64 = pem.replaceAll("-----BEGIN [A-Z ]+-----", "").replaceAll("-----END [A-Z ]+-----", "").replaceAll("\\s", "");
        byte[] der = Base64.getDecoder().decode(base64);
        return KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(der));
    }

    static PublicKey parsePublicKey(String pem) throws Exception {
        String base64 = pem.replaceAll("-----BEGIN [A-Z ]+-----", "").replaceAll("-----END [A-Z ]+-----", "").replaceAll("\\s", "");
        byte[] der = Base64.getDecoder().decode(base64);
        return KeyFactory.getInstance("RSA").generatePublic(new X509EncodedKeySpec(der));
    }

    private static KeyPair generateRsaKeyPair() {
        try {
            KeyPairGenerator gen = KeyPairGenerator.getInstance("RSA");
            gen.initialize(2048);
            return gen.generateKeyPair();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("RSA not available", e);
        }
    }

    public String generateAccessToken(User user) {
        Instant now = Instant.now();
        Instant exp = now.plus(properties.getAccessTokenTtl());
        return Jwts.builder()
                .issuer("dawnstack")
                .subject(String.valueOf(user.getId()))
                .claim("username", user.getUsername())
                .claim("displayName", user.getDisplayName())
                .issuedAt(Date.from(now))
                .expiration(Date.from(exp))
                .signWith(privateKey, Jwts.SIG.RS256)
                .compact();
    }

    /** 解析并校验签名与有效期，返回认证主体；无效时抛出 JwtException */
    public AuthUser parseAccessToken(String token) {
        Claims claims = Jwts.parser()
                .verifyWith(publicKey)
                .requireIssuer("dawnstack")
                .build()
                .parseSignedClaims(token)
                .getPayload();
        Long uid = Long.valueOf(claims.getSubject());
        return new AuthUser(uid, claims.get("username", String.class), claims.get("displayName", String.class));
    }

    public long accessTokenTtlSeconds() {
        return properties.getAccessTokenTtl().toSeconds();
    }
}
