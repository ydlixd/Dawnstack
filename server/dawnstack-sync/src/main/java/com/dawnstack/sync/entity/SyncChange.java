package com.dawnstack.sync.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.OffsetDateTime;

/** 同步变更日志：id 即全局递增游标（cursor）。 */
@Data
@TableName("qs_sync_change")
public class SyncChange {
    @TableId(type = IdType.AUTO)
    private Long id;
    private Long userId;
    private String deviceId;
    private String entityType;
    private String entityId;
    private String payload;
    private Long clientUpdatedAt;
    private Integer deleted;
    private OffsetDateTime createdAt;
}
