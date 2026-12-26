package com.dawnstack.boot;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.CommandLineRunner;
import org.springframework.stereotype.Component;

/**
 * Logs the outcome of the one-time administrator bootstrap after its transaction commits.
 *
 * <p>An operator-supplied password is never logged. A generated password is emitted once and
 * must be stored by the operator; it cannot be recovered from the BCrypt hash later.</p>
 */
@Component
public class DataInitializer implements CommandLineRunner {

    private static final Logger log = LoggerFactory.getLogger(DataInitializer.class);

    private final FirstAdminBootstrap firstAdminBootstrap;

    public DataInitializer(FirstAdminBootstrap firstAdminBootstrap) {
        this.firstAdminBootstrap = firstAdminBootstrap;
    }

    @Override
    public void run(String... args) {
        FirstAdminBootstrap.BootstrapResult result = firstAdminBootstrap.bootstrapIfNeeded();
        if (!result.created()) {
            log.debug("用户表已有账号，跳过首次管理员初始化");
            return;
        }
        if (result.passwordGenerated()) {
            log.warn("已创建首次管理员 {}。一次性初始口令（仅本次输出，请立即保存）：{}",
                    result.username(), result.initialPassword());
        } else {
            log.info("已创建首次管理员 {}；初始口令来自 DAWNSTACK_ADMIN_PASSWORD，不在日志中输出",
                    result.username());
        }
        if (result.demoSeeded()) {
            log.info("已创建演示账号 demo（已禁用，无可用口令）");
        }
    }
}
