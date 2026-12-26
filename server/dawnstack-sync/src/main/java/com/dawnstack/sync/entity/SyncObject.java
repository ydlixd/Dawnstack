package com.dawnstack.sync.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.time.OffsetDateTime;

/** 每个用户每个实体的最新状态（用于冲突判断与拉取）。 */
@Data
@TableName("qs_sync_object")
public class SyncObject {
    @TableId(type = IdType.AUTO)
    private Long id;
    private Long userId;
    private String entityType;
    private String entityId;
    private String payload;
    private Long clientUpdatedAt;
    private Integer deleted;
    private OffsetDateTime updatedAt;
}
