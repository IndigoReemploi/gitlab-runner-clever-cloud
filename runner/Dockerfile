# GitLab Runner (docker executor) for Clever Cloud.
# Jobs run in sibling containers through the VM's Docker socket
# (CC_MOUNT_DOCKER_SOCKET=true on the Clever Cloud side).
FROM gitlab/gitlab-runner:alpine-v19.6.1

# socat: relay in front of Clever Cloud's Docker socket (see entrypoint.sh).
RUN apk add --no-cache socat

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Port Clever Cloud expects; served by the runner's metrics endpoint.
EXPOSE 8080

ENTRYPOINT ["/entrypoint.sh"]
