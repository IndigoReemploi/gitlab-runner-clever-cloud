# GitLab Runner (executor docker) pour Clever Cloud.
# Les jobs tournent dans des conteneurs frères via le socket Docker de la VM
# (CC_MOUNT_DOCKER_SOCKET=true côté Clever Cloud).
FROM gitlab/gitlab-runner:alpine-v19.6.0

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# Port attendu par Clever Cloud ; servi par le endpoint métriques du runner.
EXPOSE 8080

ENTRYPOINT ["/entrypoint.sh"]
