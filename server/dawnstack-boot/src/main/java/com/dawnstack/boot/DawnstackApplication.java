package com.dawnstack.boot;

import org.mybatis.spring.annotation.MapperScan;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.autoconfigure.security.servlet.UserDetailsServiceAutoConfiguration;

/**
 * Dawnstack 云端协作服务启动类。
 * 模块：common / auth / team / share / sync / realtime / files / boot。
 */
// 该服务只使用自定义 JWT 认证；关闭默认内存用户，避免启动时生成并打印无用的随机口令。
@SpringBootApplication(scanBasePackages = "com.dawnstack",
        exclude = UserDetailsServiceAutoConfiguration.class)
@MapperScan({
        "com.dawnstack.auth.mapper",
        "com.dawnstack.team.mapper",
        "com.dawnstack.share.mapper",
        "com.dawnstack.sync.mapper"
})
public class DawnstackApplication {

    public static void main(String[] args) {
        SpringApplication.run(DawnstackApplication.class, args);
    }
}
