# 旭栈 · Dawnstack 云端协作服务镜像（多阶段构建）
FROM maven:3.10.2-eclipse-temurin-27 AS build
WORKDIR /build
COPY pom.xml .
COPY dawnstack-common/pom.xml dawnstack-common/
COPY dawnstack-auth/pom.xml dawnstack-auth/
COPY dawnstack-team/pom.xml dawnstack-team/
COPY dawnstack-share/pom.xml dawnstack-share/
COPY dawnstack-sync/pom.xml dawnstack-sync/
COPY dawnstack-realtime/pom.xml dawnstack-realtime/
COPY dawnstack-files/pom.xml dawnstack-files/
COPY dawnstack-boot/pom.xml dawnstack-boot/
RUN mvn -B -q dependency:go-offline -DskipTests || true
COPY . .
RUN mvn -B -DskipTests package

FROM eclipse-temurin:21-jre
WORKDIR /app
# add by ydlixd 2026-12-23: 安全修复 M7，容器以非 root 用户运行，避免容器内进程提权 / 写入宿主机挂载
RUN groupadd --system dawnstack \
    && useradd --system --gid dawnstack --home-dir /app --shell /usr/sbin/nologin dawnstack \
    && mkdir -p /data/uploads && chown -R dawnstack:dawnstack /app /data
ENV SPRING_PROFILES_ACTIVE=prod TZ=Asia/Shanghai
COPY --from=build --chown=dawnstack:dawnstack /build/dawnstack-boot/target/dawnstack-boot-1.0.0.jar /app/dawnstack-server.jar
USER dawnstack
EXPOSE 8080
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75", "-jar", "/app/dawnstack-server.jar"]
