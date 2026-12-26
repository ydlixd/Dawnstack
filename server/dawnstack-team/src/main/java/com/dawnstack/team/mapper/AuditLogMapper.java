package com.dawnstack.team.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.dawnstack.team.entity.AuditLog;
import org.apache.ibatis.annotations.Mapper;

@Mapper
public interface AuditLogMapper extends BaseMapper<AuditLog> {
}
