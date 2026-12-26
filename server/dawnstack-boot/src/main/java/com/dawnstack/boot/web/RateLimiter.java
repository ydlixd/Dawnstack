package com.dawnstack.boot.web;

/** 限流后端抽象：默认单实例内存实现，多实例部署可切换 Redis 实现。 */
public interface RateLimiter {

    /** 在窗口期内尝试获取一次配额，返回是否允许 */
    boolean tryAcquire(String key, int limit, long windowSeconds);
}
