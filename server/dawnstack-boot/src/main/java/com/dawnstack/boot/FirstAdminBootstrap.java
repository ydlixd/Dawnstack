package com.dawnstack.boot;

import com.dawnstack.auth.entity.User;
import com.dawnstack.auth.mapper.UserMapper;
import com.dawnstack.team.entity.Team;
import com.dawnstack.team.entity.TeamMember;
import com.dawnstack.team.mapper.TeamMapper;
import com.dawnstack.team.mapper.TeamMemberMapper;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.OffsetDateTime;

/**
 * First-run account provisioning.
 *
 * <p>The database never contains a default password. When the user table is empty, an
 * administrator is created with either the explicitly supplied bootstrap password or a
 * cryptographically random password. Existing users are never inspected or updated, so a
 * restart cannot reset credentials.</p>
 */
@Service
public class FirstAdminBootstrap {

    public static final String ADMIN_USERNAME = "admin";
    static final int MIN_PASSWORD_LENGTH = 12;
    static final int MAX_BCRYPT_PASSWORD_BYTES = 72;

    private static final String UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
    private static final String LOWER = "abcdefghijkmnopqrstuvwxyz";
    private static final String DIGITS = "23456789";
    private static final String ALPHABET = UPPER + LOWER + DIGITS;
    private static final int GENERATED_PASSWORD_LENGTH = 24;

    private final UserMapper userMapper;
    private final TeamMapper teamMapper;
    private final TeamMemberMapper memberMapper;
    private final PasswordEncoder passwordEncoder;
    private final String bootstrapPassword;
    private final boolean seedDemo;
    private final SecureRandom secureRandom = new SecureRandom();

    public FirstAdminBootstrap(UserMapper userMapper, TeamMapper teamMapper, TeamMemberMapper memberMapper,
                               PasswordEncoder passwordEncoder,
                               @Value("${dawnstack.bootstrap.admin-password:}") String bootstrapPassword,
                               @Value("${dawnstack.seed-demo:false}") boolean seedDemo) {
        this.userMapper = userMapper;
        this.teamMapper = teamMapper;
        this.memberMapper = memberMapper;
        this.passwordEncoder = passwordEncoder;
        this.bootstrapPassword = bootstrapPassword == null ? "" : bootstrapPassword;
        this.seedDemo = seedDemo;
    }

    /**
     * Runs in its own transaction. The one-time password is logged by the caller only after
     * this transaction has committed, so a failed insert cannot disclose an unusable password.
     */
    @Transactional
    public BootstrapResult bootstrapIfNeeded() {
        Long count = userMapper.selectCount(null);
        if (count != null && count > 0) {
            return BootstrapResult.skipped();
        }

        boolean generated = bootstrapPassword.isBlank();
        String initialPassword;
        if (generated) {
            initialPassword = generateStrongPassword();
        } else {
            validateConfiguredPassword(bootstrapPassword);
            initialPassword = bootstrapPassword;
        }

        User admin = createUser(ADMIN_USERNAME, initialPassword, "系统管理员", 1);
        Team team = new Team();
        team.setName("Dawnstack 默认团队");
        team.setOwnerId(admin.getId());
        team.setCreatedAt(OffsetDateTime.now());
        teamMapper.insert(team);
        addMember(team.getId(), admin.getId(), "OWNER");

        if (seedDemo) {
            // A disabled row is useful for UI/demo fixtures but must never have a known or
            // recoverable credential. The random raw value is discarded immediately.
            User demo = createUser("demo", randomToken(32), "演示用户", 0);
            addMember(team.getId(), demo.getId(), "MEMBER");
        }

        // Never return the operator-supplied secret to the logging caller.
        return new BootstrapResult(true, admin.getUsername(), generated ? initialPassword : null,
                generated, seedDemo);
    }

    private void validateConfiguredPassword(String password) {
        if (password.length() < MIN_PASSWORD_LENGTH) {
            throw new IllegalStateException("DAWNSTACK_ADMIN_PASSWORD 至少需要 "
                    + MIN_PASSWORD_LENGTH + " 个字符");
        }
        if (password.getBytes(StandardCharsets.UTF_8).length > MAX_BCRYPT_PASSWORD_BYTES) {
            throw new IllegalStateException("DAWNSTACK_ADMIN_PASSWORD 的 UTF-8 编码不能超过 "
                    + MAX_BCRYPT_PASSWORD_BYTES + " 字节");
        }
    }

    private String generateStrongPassword() {
        char[] password = new char[GENERATED_PASSWORD_LENGTH];
        password[0] = UPPER.charAt(secureRandom.nextInt(UPPER.length()));
        password[1] = LOWER.charAt(secureRandom.nextInt(LOWER.length()));
        password[2] = DIGITS.charAt(secureRandom.nextInt(DIGITS.length()));
        password[3] = DIGITS.charAt(secureRandom.nextInt(DIGITS.length()));
        for (int i = 4; i < password.length; i++) {
            password[i] = ALPHABET.charAt(secureRandom.nextInt(ALPHABET.length()));
        }
        for (int i = password.length - 1; i > 0; i--) {
            int j = secureRandom.nextInt(i + 1);
            char swap = password[i];
            password[i] = password[j];
            password[j] = swap;
        }
        return new String(password);
    }

    private String randomToken(int byteCount) {
        byte[] bytes = new byte[byteCount];
        secureRandom.nextBytes(bytes);
        return java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    private User createUser(String username, String rawPassword, String displayName, int status) {
        User user = new User();
        user.setUsername(username);
        user.setPasswordHash(passwordEncoder.encode(rawPassword));
        user.setDisplayName(displayName);
        user.setStatus(status);
        user.setCreatedAt(OffsetDateTime.now());
        userMapper.insert(user);
        return user;
    }

    private void addMember(Long teamId, Long userId, String role) {
        TeamMember member = new TeamMember();
        member.setTeamId(teamId);
        member.setUserId(userId);
        member.setRole(role);
        member.setJoinedAt(OffsetDateTime.now());
        memberMapper.insert(member);
    }

    public record BootstrapResult(boolean created, String username, String initialPassword,
                                  boolean passwordGenerated, boolean demoSeeded) {
        static BootstrapResult skipped() {
            return new BootstrapResult(false, null, null, false, false);
        }
    }
}
